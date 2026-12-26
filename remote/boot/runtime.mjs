import { createFresh, MAX_FRESH, survivor } from './fresh.mjs'
import { openHost } from './host.mjs'
import { startLink } from './link.mjs'
import { createPanes } from './panes.mjs'

/** Saved sessions get this long before a recovery session is started. */
const RECOVERY_MS = 60000
/** A session that ends sooner did not work. */
const STABLE_MS = 30000

// The only authority for launches is the supervisor's local DPAPI snapshot.
// The phone sees pane handles, never command lines, profile paths or pipe credentials.
//
// The link comes first and depends on nothing else here: with nobody at the
// PC it is the only way to see that something is wrong, and to repair it.
export function startWorker({ device, hostDir, mcp, panes, launches = [], home, origin },
  onState, onStop, signal, { open = openHost, connect = startLink, interval = 1000, patience = RECOVERY_MS } = {}) {
  if (!Array.isArray(panes) || panes.length > 64) throw Error('Invalid snapshot')
  signal?.throwIfAborted()
  const began = performance.now()
  let available = false
  let host, link, linked = 'connecting', closed = false, closing, status, wake, serving
  /** A create was sent and its answer never came. The host's list settles it. */
  let uncertain = false
  const pending = new Set()
  const live = new Map()
  const earlyExit = new Map()
  /** Sessions started here or by an earlier worker, by terminal id. */
  const extra = new Map()
  let recovery
  const fresh = launches.length ? createFresh({ launches, home },
    known, pane => startExtra(pane, true)) : undefined
  const views = createPanes(panes, (...args) => host ? host.write(...args) : Promise.reject(Error('No host')),
    fresh, () => available)
  const attempts = panes.map(pane => ({ pane, due: 0, failures: 0 }))
  const again = { due: 0, failures: 0 }
  const backoff = a => performance.now() + Math.min(60000, interval * 2 ** Math.min(6, a.failures++))

  function close() {
    if (closing) return closing
    closed = true
    signal?.removeEventListener('abort', close)
    wake?.()
    link?.close()
    // Never close the pipe between a create request and its acknowledgment.
    closing = (async () => {
      await Promise.allSettled([...pending, serving])
      views.close()
      await host?.close()
      if (uncertain || host?.drained() === false) return null
      return Array.from(live, ([terminalId, spawnId]) => ({ terminalId, spawnId }))
    })()
    return closing
  }
  function publish() {
    if (closed) return
    const count = panes.filter(p => views.live(p.terminalId)).length
    const next = linked !== 'online' ? linked : !available ? 'terminal host unavailable'
      : count === panes.length && count ? 'online' : count ? 'partial' : 'recovery'
    if (next !== status) onState(status = next)
  }
  const pause = ms => new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    wake = () => { clearTimeout(timer); resolve() }
  })
  async function run(id, request) {
    earlyExit.delete(id)
    const job = request()
    pending.add(job)
    try {
      const { spawnId } = await job
      if (earlyExit.get(id) !== spawnId) live.set(id, spawnId)
      if (!closed) views.ready(id, spawnId)
    } finally { pending.delete(job) }
  }
  /** All panes. Ended ones make room once there are too many. */
  function known() {
    if (extra.size >= MAX_FRESH) for (const id of [...extra.keys()]) if (views.ended(id)) forget(id)
    return [...panes, ...extra.values()]
  }
  function forget(id) {
    extra.delete(id)
    views.remove(id)
  }
  async function startExtra(pane, create) {
    if (closed || !available) throw Error('No host')
    const own = host
    // A pane the saved list already carries is that pane. It must never be
    // added twice, nor be forgotten because the second add failed.
    if (extra.has(pane.terminalId) || panes.some(p => p.terminalId === pane.terminalId)) throw Error('Known pane')
    extra.set(pane.terminalId, pane)
    try {
      views.add(pane)
      await run(pane.terminalId, () => create ? own.ensure(pane, () => !closed) : own.attach(pane))
    } catch (e) {
      if (!closed) forget(pane.terminalId)
      throw e
    } finally { publish() }
  }
  async function supervise() {
    // Limit rapid failures per pane, but continue trying after a slow profile
    // mount. Reset the delay only after a stable process, not merely a spawn.
    for (const a of attempts) {
      if (closed || !host) return
      const id = a.pane.terminalId
      const now = performance.now()
      if (views.live(id)) {
        if (now - a.started >= STABLE_MS) a.failures = 0
        continue
      }
      if (now < a.due) continue
      views.reset(a.pane)
      try {
        const own = host
        await run(id, () => own.ensure(a.pane, () => !closed))
        a.started = performance.now()
      } catch {
        if (closed) return
        views.unavailable(id)
      }
      a.due = backoff(a)
      publish()
    }
    await recover()
    publish()
  }
  /** Nothing to talk to: open a session nobody asked for. */
  async function recover() {
    const now = performance.now()
    if (recovery && views.live(recovery.id)) {
      if (now - recovery.started >= STABLE_MS) again.failures = 0
      return
    }
    if (!fresh || closed || !host || now < again.due) return
    if (panes.length && now - began < patience) return
    if ([...panes, ...extra.values()].some(p => views.live(p.terminalId))) return
    if (recovery) forget(recovery.id)
    const pane = fresh.recovery()
    again.due = backoff(again)
    recovery = undefined
    try {
      await startExtra(pane, true)
      recovery = { id: pane.terminalId, started: performance.now() }
    } catch { /* the next candidate follows */ }
  }
  /** One connection to the terminal host, until it is lost. */
  async function serve() {
    let lost = false
    const opened = await open({ hostDir, mcp, onData: views.onData, onAttach: views.onAttach,
      onExit(id, spawn) {
        if (live.get(id) === spawn) live.delete(id)
        else earlyExit.set(id, spawn)
        views.onExit(id, spawn)
        publish()
      },
      onDisconnect: () => { available = false; lost = true; wake?.() } })
    host = opened
    try {
      if (closed) return
      // An earlier worker's own sessions. The host has them, nobody else.
      const survivors = await opened.fresh()
      if (closed || lost) return
      uncertain = false
      available = true
      for (const t of survivors)
        if (!extra.has(t.terminalId) && !panes.some(p => p.terminalId === t.terminalId))
          await startExtra(survivor(t), false).catch(() => {})
      while (!closed && !lost) {
        await supervise()
        if (!closed && !lost) await pause(interval)
      }
    } finally {
      // On close the caller still needs this host's verdict.
      if (!closed) {
        available = false
        host = undefined
        await opened.close()
        uncertain ||= !opened.drained()
        live.clear()
        earlyExit.clear()
        for (const id of [...extra.keys()]) forget(id)
        for (const a of attempts) { views.unavailable(a.pane.terminalId); a.due = 0 }
        publish()
      }
    }
  }
  async function loop() {
    for (let failures = 0; !closed; failures++) {
      const started = performance.now()
      try { await serve() } catch { /* reported by publish */ }
      publish()
      if (performance.now() - started >= STABLE_MS) failures = 0
      if (!closed) await pause(Math.min(30000, interval * 2 ** Math.min(5, failures)))
    }
  }
  signal?.addEventListener('abort', close, { once: true })
  onState(status = 'connecting')
  link = connect({ device, origin, execute: views.execute, watch: views.watch,
    onStatus: s => { linked = s; publish() },
    onRevoked: () => { if (!closed) { void close(); onStop('revoked') } } })
  // A null directory means the supervisor could not verify the binary.
  // It will reload us with a checked directory once the installation recovers.
  if (hostDir !== null) serving = loop()
  return { close }
}
