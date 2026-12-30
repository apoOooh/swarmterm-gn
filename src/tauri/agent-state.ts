import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type { DisplayState } from '@/lib/agent-state/types'
import type { ChoiceQuestion } from '@/lib/choice-freetext'

/**
 * Push one pane's agent display state down to Rust (`commands::report_agent_state`),
 * where the MCP War Room peer verbs read it. Rust drops reports for ids that are
 * not live terminals, so a report racing a kill is harmless.
 */
export const reportAgentState = (id: string, display: DisplayState): Promise<void> =>
  invoke('report_agent_state', { id, display })

/**
 * One Claude Code hook event, relayed by Rust's `POST /hook` route. Mirrors
 * `src-tauri/src/hook/mod.rs::AgentHookEvent` (serde camelCase / snake_case
 * signal) — keep the two in lockstep. `forget` means the pane's session
 * started or ended: drop hook authority and let screen-scrape resume alone.
 * Consumed by S5.3's detector routing.
 */
export type AgentHookSignal = 'working' | 'blocked' | 'idle' | 'forget'

export interface AgentHookEvent {
  terminalId: string
  signal: AgentHookSignal
  atMs: number
  /** SWA-107: only on the PermissionRequest that opens an AskUserQuestion dialog. */
  choice?: ChoiceQuestion[]
}

export const onAgentHook = (handler: (e: AgentHookEvent) => void): Promise<UnlistenFn> =>
  listen<AgentHookEvent>('agent:hook', (event) => handler(event.payload))

/**
 * SWA-110: a subagent started or stopped in a pane (Claude Code's
 * SubagentStart / SubagentStop hooks). Mirrors
 * `src-tauri/src/hook/mod.rs::AgentSubagentEvent`. Feeds the per-pane count a
 * queued subscription switch waits on; carries no agent state.
 */
export interface AgentSubagentEvent {
  terminalId: string
  spawnId: string
  edge: 'start' | 'stop'
  atMs: number
}

export const onAgentSubagent = (handler: (e: AgentSubagentEvent) => void): Promise<UnlistenFn> =>
  listen<AgentSubagentEvent>('agent:subagent', (event) => handler(event.payload))

/**
 * One context-window usage sample for a Claude Code pane, relayed by Rust's
 * `GET /status?ctx=` route (the status line rides its own percentage on the
 * probe it already sends every render). Mirrors
 * `src-tauri/src/mcp/context_usage.rs::AgentContextEvent` (serde camelCase) —
 * keep the two in lockstep. Rust dedupes on the rounded integer, so one event
 * means the chip's number actually changed. `pct: null` means the pane has no
 * context data any more — cleared on `/clear`-style resets, session end, or a
 * status line that could not parse its stdin — and the chip must disappear
 * rather than show 0 %. Consumed by S15.2's context chip.
 */
export interface AgentContextEvent {
  terminalId: string
  pct: number | null
  atMs: number
}

/**
 * One account rate-limit sample from a Claude Code pane (`GET /status?rl5=…`),
 * lockstep with `src-tauri/src/mcp/rate_limits.rs::AgentUsageEvent`. Rust only
 * emits on change and never emits an empty sample.
 */
export interface AgentUsageEvent {
  identity: string
  terminalId: string
  spawnId: string
  fiveHour: { pct: number; resetsAt: number | null } | null
  sevenDay: { pct: number; resetsAt: number | null } | null
  atMs: number
}

export const onAgentUsage = (handler: (e: AgentUsageEvent) => void): Promise<UnlistenFn> =>
  listen<AgentUsageEvent>('agent:usage', (event) => handler(event.payload))

export const onAgentContext = (handler: (e: AgentContextEvent) => void): Promise<UnlistenFn> =>
  listen<AgentContextEvent>('agent:context', (event) => handler(event.payload))

/**
 * SWA-114: a Claude Code pane hit a subscription limit (StopFailure,
 * `error: rate_limit`, 5-hour/session or weekly text). Mirrors
 * `src-tauri/src/hook/limit.rs::AgentLimitEvent`. `reset` is the printed
 * reset time in the local clock (month/day only when the text named a
 * date); the error text itself never leaves the pane.
 */
export type LimitWindow = 'five-hour' | 'weekly'

export interface LimitReset {
  month?: number
  day?: number
  hour: number
  minute: number
  timeZoneCode?: number
}

/** Numeric comparison only. Keep the error text inside the CLI hook. */
export function timeZoneCode(zone: string): number {
  let hash = 2166136261
  for (const c of zone.toLowerCase()) hash = Math.imul(hash ^ c.charCodeAt(0), 16777619) >>> 0
  return hash
}

export interface AgentLimitEvent {
  identity: string
  terminalId: string
  spawnId: string
  sessionId: string
  window: LimitWindow
  reset?: LimitReset
  atMs: number
}

export const onAgentLimit = (handler: (e: AgentLimitEvent) => void): Promise<UnlistenFn> =>
  listen<AgentLimitEvent>('agent:limit', (event) => handler(event.payload))
