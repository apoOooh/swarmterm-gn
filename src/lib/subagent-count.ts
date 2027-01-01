import { afterLastHorizontalRule, promptBoxBody } from './agent-state/regions'

/**
 * Running subagents per pane (SWA-110), from Claude Code's SubagentStart /
 * SubagentStop hooks. A subscription switch respawns the CLI and would kill
 * them, so a queued switch waits until the count is zero.
 *
 * The main agent's Stop deliberately does NOT clear the count: background
 * subagents keep running after the turn that started them ended. For a
 * manual switch or a hard limit a lost stop expires after SUBAGENT_STALE_MS.
 * A threshold switch keeps waiting until completion or explicit approval.
 * A new pane generation reads as zero because the respawn ended them all.
 */
export const SUBAGENT_STALE_MS = 30 * 60_000

export interface SubagentEntry {
  generation: number
  count: number
  lastEdgeAt: number
  /** A verified subscription StopFailure may have orphaned this count. */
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

/** Claude's live controls, never old output, draft text or the status
 *  line's cumulative "agents N" transcript statistic. Counts can wrap. */
function liveJobs(screen: string, retry?: boolean): string[] {
  // Retry has already verified the box using xterm's real cell widths.
  if (!retry && !/^\s*❯(?:\s|$)/.test(promptBoxBody(screen))) return []
  const footer = afterLastHorizontalRule(screen).replace(/\s/g, '').toLowerCase()
  return footer.match(/(?:←[1-9]\d*agents?|[1-9]\d*(?:shells?|background(?:commands?|tasks?)|agents?running))/g) ?? []
}

/** A threshold waits for the actual helper stop, even on a long turn. On
 *  a hard limit the hook can be orphaned, so only live evidence may keep
 *  holding indefinitely. A helper's shell can outlive its own stop. */
export function poolBackgroundWork(input: {
  retry?: boolean
  commands: string; agent?: SubagentEntry; generation?: number; now: number; limited: boolean; screen: string
}): string {
  const { commands, agent, generation, now, limited, screen } = input
  const helpers = limited ? runningSubagents(agent, generation, now)
    : agent && agent.generation === generation && !agent.interrupted ? agent.count : 0
  const live = liveJobs(screen, input.retry)
  return commands || helpers || live.length ? JSON.stringify([commands, helpers, agent?.lastEdgeAt, live]) : ''
}
