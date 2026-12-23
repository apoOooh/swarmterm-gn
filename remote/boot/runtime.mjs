import { openHost } from './host.mjs'
import { startLink } from './link.mjs'
import { createPanes } from './panes.mjs'

// The only authority for launches is the supervisor's local DPAPI snapshot.
// The phone sees pane handles, never command lines, profile paths or pipe credentials.
export async function startWorker({ device, dataDir, hostExe, version, panes, origin },
  onState, onStop, signal) {
  if (!Array.isArray(panes) || !panes.length || panes.length > 64) throw Error('Invalid snapshot')
  let host, link, closed = false
  const views = createPanes(panes, (...args) => host.write(...args))
  function close() {
    if (closed) return
    closed = true
    signal?.removeEventListener('abort', close)
    link?.close()
    views.close()
    host?.close()
  }
  function stop(reason) {
    if (closed) return
    close()
    onStop(reason)
  }
  signal?.throwIfAborted()
  signal?.addEventListener('abort', close, { once: true })
  try {
    host = await openHost({ dataDir, hostExe, version, onData: views.onData, onExit: views.onExit,
      onDisconnect: () => stop('host unavailable') })
    if (closed) {
      host.close()
      throw Error('Stopped')
    }
    let count = 0
    for (const pane of panes) {
      if (closed) throw Error('Stopped')
      try {
        const { spawnId } = await host.ensure(pane)
        views.ready(pane.terminalId, spawnId)
        count++
      } catch {
        views.unavailable(pane.terminalId)
      }
    }
    if (closed || !count) throw Error('No panes available')
    link = startLink({ device, origin, execute: views.execute, watch: views.watch,
      onStatus: s => onState(s === 'online' && count < panes.length ? 'partial' : s),
      onRevoked: () => stop('revoked') })
    return { close }
  } catch (e) {
    close()
    throw e
  }
}
