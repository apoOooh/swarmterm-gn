/**
 * One line of the account switch trail (diagnostics/pool-rotation.log,
 * release builds too): which pane, what happened, and plain enums/numbers.
 * Never a prompt, a draft or a token: callers pass hold/drop reasons,
 * phases and durations only, and strings are cut short here as a guard.
 */
export type PoolLogEvent = 'queued' | 'held' | 'switched' | 'dropped' | 'failed' | 'bound-reached' |
  /** The wrap-up notice: armed, handed to the agent (`via`), or never out. */
  'notice-armed' | 'notice-sent' | 'notice-undelivered' |
  /** Moved, but the pane is in another conversation: no continue prompt. */
  'continue-skipped'

export type PoolLogValue = string | number | boolean | null

const MAX_VALUE = 120

export function poolLogLine(terminalId: string, event: PoolLogEvent, data: Record<string, PoolLogValue> = {}): string {
  const safe: Record<string, PoolLogValue> = {}
  for (const [k, v] of Object.entries(data)) safe[k] = typeof v === 'string' ? v.replace(/[\r\n]+/g, ' ').slice(0, MAX_VALUE) : v
  return JSON.stringify({ pane: terminalId.slice(0, 8), event, ...safe })
}

/** Coarse class of a failed session copy for the log: never the error text,
 *  which may carry paths or account names. */
export type PoolErrorClass = 'not-found' | 'permission' | 'disk' | 'timeout' | 'other'

export function poolErrorClass(error: string): PoolErrorClass {
  const e = error.toLowerCase()
  if (/not found|no such file|enoent|cannot find/.test(e)) return 'not-found'
  if (/denied|permission|eacces|eperm/.test(e)) return 'permission'
  if (/disk full|no space|enospc/.test(e)) return 'disk'
  if (/timed? ?out|timeout/.test(e)) return 'timeout'
  return 'other'
}
