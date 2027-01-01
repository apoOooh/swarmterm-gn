import type { PoolRotation } from './pool-rotation'

/**
 * One line of the account switch trail (diagnostics/pool-rotation.log,
 * release builds too): which pane, what happened, and plain enums/numbers.
 * Never a prompt, a draft or a token: callers pass hold/drop reasons,
 * phases and durations only, and strings are cut short here as a guard.
 */
export type PoolLogEvent = 'queued' | 'held' | 'switched' | 'dropped' | 'failed' | 'bound-reached' |
  /** Post-switch copy dialog outcome, never the displayed recipient. */
  'ownership' | 'recovery' |
  /** The wrap-up notice: armed, handed to the agent (`via`), or never out. */
  'notice-armed' | 'notice-sent' | 'notice-undelivered' |
  /** Moved, but the pane is in another conversation: no continue prompt. */
  'continue-skipped'

export type PoolLogValue = string | number | boolean | null

/** Project only numeric usage and known enums. Recompute the countdown at
 *  each stage, including when a hold lasts until the source resets. */
export function rotationLog(r: Pick<PoolRotation, 'trigger' | 'reason'> | undefined, now = Date.now()): Record<string, PoolLogValue> {
  const reason = r?.reason
  return {
    trigger: r?.trigger ?? null,
    window: reason?.window ?? null,
    pct: reason?.pct ?? null,
    threshold: reason?.threshold ?? null,
    minutesUntilReset: reason?.resetsAt ? Math.max(0, Math.ceil((reason.resetsAt * 1000 - now) / 60_000)) : null
  }
}

const MAX_VALUE = 120

export function poolLogLine(terminalId: string, event: PoolLogEvent, data: Record<string, PoolLogValue> = {}): string {
  const safe: Record<string, PoolLogValue> = {}
  for (const [k, v] of Object.entries(data)) safe[k] = typeof v === 'string' ? v.replace(/[\r\n]+/g, ' ').slice(0, MAX_VALUE) : v
  return JSON.stringify({ pane: terminalId.slice(0, 8), event, ...safe })
}

/** Coarse class of a failed session copy for the log: never the error text,
 *  which may carry paths or account names. */
export type PoolErrorClass = 'not-found' | 'permission' | 'disk' | 'timeout' | 'other' |
  /** Our own refusals (`share/transfer.rs`, `transfer_agent_session`, the switch runtime). */
  'conversation' | 'no-conversation' | 'changed' | 'conflict' | 'store' | 'login' | 'profile' | 'not-ready'

const OWN: readonly [PoolErrorClass, RegExp][] = [
  ['conversation', /cannot verify the conversation/],
  ['no-conversation', /conversation unavailable/],
  ['changed', /conversation changed while/],
  ['conflict', /already contains a different conversation/],
  ['store', /session store cannot be safely read/],
  ['login', /login changed|login is no longer/],
  ['profile', /account profile|member of this pool/],
  ['not-ready', /wait for the (?:running agent|pane)/],
]

export function poolErrorClass(error: string): PoolErrorClass {
  const e = error.toLowerCase()
  const own = OWN.find(([, text]) => text.test(e))
  if (own) return own[0]
  if (/not found|no such file|enoent|cannot find/.test(e)) return 'not-found'
  if (/denied|permission|eacces|eperm/.test(e)) return 'permission'
  if (/disk full|no space|enospc/.test(e)) return 'disk'
  if (/timed? ?out|timeout/.test(e)) return 'timeout'
  return 'other'
}
