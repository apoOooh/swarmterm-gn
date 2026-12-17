/**
 * One line of the pool rotation trail (diagnostics/pool-rotation.log,
 * release builds too): which pane, what happened, and plain enums/numbers.
 * Never a prompt, a draft or a token: callers pass hold/drop reasons,
 * phases and durations only, and strings are cut short here as a guard.
 */
export type PoolLogEvent = 'queued' | 'held' | 'switched' | 'dropped' | 'failed' | 'bound-reached'

export type PoolLogValue = string | number | boolean | null

const MAX_VALUE = 120

export function poolLogLine(terminalId: string, event: PoolLogEvent, data: Record<string, PoolLogValue> = {}): string {
  const safe: Record<string, PoolLogValue> = {}
  for (const [k, v] of Object.entries(data)) safe[k] = typeof v === 'string' ? v.replace(/[\r\n]+/g, ' ').slice(0, MAX_VALUE) : v
  return JSON.stringify({ pane: terminalId.slice(0, 8), event, ...safe })
}
