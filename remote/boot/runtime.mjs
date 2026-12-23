import { openHost } from './host.mjs'
import { startLink } from './link.mjs'
import { createPanes } from './panes.mjs'

// The only authority for launches is the supervisor's local DPAPI snapshot.
// The phone sees pane handles, never command lines, profile paths or pipe credentials.
export async function startWorker({ device, dataDir, hostExe, version, panes, origin },
  onState, onStop, signal, { open = openHost, connect = startLink, interval = 1000 } = {}) {
  if (!Array.isArray(panes) || !panes.length || panes.length > 64) throw Error('Invalid snapshot')
  let host, link, closed = false, timer, closing, pending, status
  const views = createPanes(panes, (...args) => host.write(...args))
  const attempts = panes.map(pane => ({ pane, due: 0, failures: 0 }))
  const live = new Map()
  const earlyExit = new Map()
  function close() {
    if (closing) return closing
    closed = true
    signal?.removeEventListener('abort', close)
    clearTimeout(timer)
    link?.close()
    views.close()
    // Never close the pipe between a create request and its acknowledgment.
    closing = (async () => {
      if (pending) await pending.catch(() => {})
      host?.close()
      if (host && !host.drained()) return null
      return Array.from(live, ([terminalId, spawnId]) => ({ terminalId, spawnId }))
    })()
    return closing
  }
  function stop(reason) {
    if (closed) return
    void close()
    onStop(reason)
  }
  function publish() {
    if (closed) return
    const count = panes.filter(p => views.live(p.terminalId)).length
    if (!count) {
      link?.close()
      link = undefined
      if (status !== 'waiting') onState('waiting')
      status = 'waiting'
    } else if (!link) {
      status = 'connecting'
      onState(status)
      link = connect({ device, origin, execute: views.execute, watch: views.watch,
        onStatus: s => {
          if (closed) return
          status = s === 'online' && panes.some(p => !views.live(p.terminalId)) ? 'partial' : s
          onState(status)
        },
        onRevoked: () => stop('revoked') })
    } else if (status === 'online' || status === 'partial') {
      const next = count < panes.length ? 'partial' : 'online'
      if (next !== status) onState(next)
      status = next
    }
  }
  async function supervise() {
    // Limit rapid failures per pane, but continue trying after a slow profile
    // mount. Reset the delay only after a stable process, not merely a spawn.
    for (const a of attempts) {
      if (closed) return
      const id = a.pane.terminalId
      const now = performance.now()
      if (views.live(id)) {
        if (now - a.started >= 30000) a.failures = 0
        continue
      }
      if (now < a.due) continue
      views.reset(a.pane)
      try {
        earlyExit.delete(id)
        pending = host.ensure(a.pane, () => !closed)
        const { spawnId } = await pending
        if (earlyExit.get(id) !== spawnId) live.set(id, spawnId)
        if (closed) return
        views.ready(id, spawnId)
        a.started = performance.now()
      } catch {
        if (closed) return
        views.unavailable(id)
      } finally { pending = undefined }
      a.due = performance.now() + Math.min(60000, interval * 2 ** Math.min(6, a.failures++))
      publish()
    }
    publish()
    if (!closed) timer = setTimeout(() => supervise().catch(() => stop('unavailable')), interval)
  }
  signal?.throwIfAborted()
  signal?.addEventListener('abort', close, { once: true })
  try {
    host = await open({ dataDir, hostExe, version, onData: views.onData, onAttach: views.onAttach,
      onExit(id, spawn) {
        if (live.get(id) === spawn) live.delete(id)
        else earlyExit.set(id, spawn)
        views.onExit(id, spawn)
        if (host) publish()
      },
      onDisconnect: () => stop('host unavailable') })
    if (closed) host.close()
    else await supervise()
    return { close }
  } catch (e) {
    await close()
    throw e
  }
}
