/**
 * Running subagents per pane (SWA-110), from Claude Code's SubagentStart /
 * SubagentStop hooks. A subscription switch respawns the CLI and would kill
 * them, so a queued switch waits until the count is zero.
 *
 * The main agent's Stop deliberately does NOT clear the count: background
 * subagents keep running after the turn that started them ended. A Stop
 * that never arrives (CLI crash, hook timeout) must not hold a switch
 * forever, so a count that has seen no edge for SUBAGENT_STALE_MS reads as
 * zero. A new pane generation reads as zero too: the respawn ended them all.
 */
export const SUBAGENT_STALE_MS = 30 * 60_000

export interface SubagentEntry {
  generation: number
  count: number
  lastEdgeAt: number
  /** A verified subscription StopFailure ended this generation's work. */
  interrupted?: true
}

export interface SubagentEdge {
  generation: number
  edge: 'start' | 'stop'
}

export function applySubagentEdge(prev: SubagentEntry | undefined, e: SubagentEdge, now: number): SubagentEntry {
  const base = prev !== undefined && prev.generation === e.generation ? prev.count : 0
  const count = e.edge === 'start' ? base + 1 : Math.max(0, base - 1)
  // Keep the raw balance for late Stop events. Once another Start arrives
  // count conservatively again, so a late Stop cannot hide new work.
  const interrupted = e.edge === 'stop' && prev?.generation === e.generation && prev.interrupted
  return { generation: e.generation, count, lastEdgeAt: now, ...(interrupted ? { interrupted } : {}) }
}

export function runningSubagents(e: SubagentEntry | undefined, generation: number | undefined, now: number): number {
  if (e === undefined || e.generation !== generation || e.interrupted) return 0
  return now - e.lastEdgeAt >= SUBAGENT_STALE_MS ? 0 : e.count
}
