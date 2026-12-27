import { useAppStore } from '@/store/app-store'
import { collectLeaves } from '@/lib/layout-tree'
import {
  getTerminalSpawnId,
  getTerminalAgentId,
  getTerminalStatus,
  getTerminalAccountId,
} from '@/lib/terminal-registry'

type Span = { start: number; end: number; owner: string }
type Pair = readonly [string, string]
const key = (pair: Pair) => JSON.stringify(pair)

// Only a continuously observed interval can establish a launch. A generation
// alone is insufficient because a single shell can resume several sessions.
export function bindingTimeline() {
  const spans = new Map<string, Span[]>()
  let previous = 0
  let monotonic = 0
  function observe(entries: Map<string, string>, at: number, clock: number) {
    const elapsed = clock - monotonic
    if (at < previous || elapsed < 0 || Math.abs(at - previous - elapsed) > 250) spans.clear()
    const continuous = elapsed < 2500
    for (const [id, history] of spans) {
      const last = history.at(-1)!
      if (continuous && last.end === previous && entries.get(id) === last.owner) last.end = at
      if (at - last.end > 10800000 || spans.size > 1024) spans.delete(id)
    }
    for (const [id, owner] of entries) {
      const history = spans.get(id) ?? []
      const last = history.at(-1)
      if (!last || last.end !== at || last.owner !== owner) {
        history.push({ start: at, end: at, owner })
        if (history.length > 128) history.shift()
      }
      spans.set(id, history)
    }
    previous = at
    monotonic = clock
  }
  function lookup(pair: Pair, queuedMs: number, submittedMs = queuedMs) {
    if (!Number.isSafeInteger(queuedMs) || !Number.isSafeInteger(submittedMs) || submittedMs > queuedMs) return
    return spans.get(key(pair))?.find((s) => s.start < submittedMs && queuedMs < s.end)?.owner
  }
  return { observe, lookup }
}
const timeline = bindingTimeline()
let started = false
let lastLookup = 0
function sample() {
  const entries = new Map<string, string>()
  const seen = new Set<string>()
  for (const w of useAppStore.getState().workspaces) {
    for (const p of collectLeaves(w.layout)) {
      const terminal = p.terminalId
      const spawn = getTerminalSpawnId(terminal)
      const session = p.sessionId ?? p.resumeSessionId
      if (
        !spawn ||
        !session ||
        !p.agentId ||
        getTerminalStatus(terminal).kind !== 'running' ||
        getTerminalAgentId(terminal) !== p.agentId ||
        getTerminalAccountId(terminal) !== p.accountId
      )
        continue
      const id = key([terminal, spawn])
      if (seen.has(id)) {
        entries.delete(id)
        continue
      }
      seen.add(id)
      entries.set(id, JSON.stringify([terminal, spawn, session, p.agentId, p.accountId]))
    }
  }
  timeline.observe(entries, Date.now(), performance.now())
}
export function startTaskBinding() {
  if (started) return
  started = true
  sample()
  const unsubscribe = useAppStore.subscribe((next, prev) => {
    if (next.workspaces !== prev.workspaces) sample()
  })
  const timer = setInterval(sample, 750)
  import.meta.hot?.dispose(() => {
    clearInterval(timer)
    unsubscribe()
  })
}
export function taskOwnerAt(pair: Pair, queuedMs: number, submittedMs?: number) {
  if (started && lastLookup !== Date.now()) {
    sample()
    lastLookup = Date.now()
  }
  return timeline.lookup(pair, queuedMs, submittedMs)
}
