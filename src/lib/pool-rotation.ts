/**
 * Account pool rotation (SWA-111): the per-pane state machine shared by the
 * wrap-up notice (SWA-113), the switch (SWA-114), the reset wait (SWA-115)
 * and the pane UI (SWA-116). Pure: the store holds one `PoolRotation` per
 * terminal id, the runtimes feed it events.
 *
 *   idle ──► preparing ──► waiting-idle ──► switching ──► idle
 *     │          │              │               │
 *     └──────────┴──────────────┴───────────────┴──► waiting-reset ──► idle | waiting-idle
 *
 * `preparing` = wrap-up notice armed or sent, the agent is finishing up.
 * `waiting-idle` = a pool switch is queued on the SWA-110 path.
 * `switching` = the switch applied, waiting for the resumed session's hook
 * before the one continue prompt. `waiting-reset` = no member is free; the
 * pane waits for `resumeAt`. Any phase may fall back to `idle` (cancel,
 * failure, pause, pane left the pool).
 */

export type RotationPhase = 'idle' | 'preparing' | 'waiting-idle' | 'switching' | 'waiting-reset'

/** Why the current cycle started. `blocked` = another pane hit the hard
 *  limit of this pane's account (the block shows in `memberAvailability`). */
export type RotationTrigger = 'threshold' | 'hard-limit' | 'blocked' | 'manual'

/** Account ids as in the pool: `null` = the default profile. */
export type MemberId = string | null

/** Source window, with the same epoch seconds as the usage sample. */
export interface RotationReason {
  window: 'five-hour' | 'seven-day'
  pct?: number
  threshold: number
  resetsAt?: number
}

export interface PoolRotation {
  poolId: string
  phase: RotationPhase
  /** Date.now() of the last phase change. */
  phaseAt: number
  /** Account the cycle started on. */
  fromAccount: MemberId
  /** Pin a pending wait to the same login even if its folder is reused. */
  fromIdentity?: string
  sessionId?: string
  spawnId?: string
  trigger?: RotationTrigger
  reason?: RotationReason
  /** Epoch ms of the source block, even if a held move wakes after expiry. */
  limitUntil?: number
  /** `${account ?? ''}|${window}|${resetsAt ?? 'none'}`: one notice and one
   *  rotation per cycle. */
  cycleKey?: string
  /** Survives `reset`, so a cycle never gets a second notice. */
  lastNoticeCycle?: string
  noticeAt?: number
  noticeVia?: 'hook' | 'prompt'
  /** Built by Rust (`pool_wrapup_arm`), never by the renderer. */
  handoffDir?: string
  handoffs?: 'written' | 'none' | 'not-needed'
  /** Next member chosen for this cycle. */
  target?: MemberId
  /** A manually confirmed target must not silently change on a re-pick. */
  confirmedTarget?: MemberId
  /** Local profile identity observed before the transfer, if available. */
  targetIdentity?: string
  /** pty generation before the switch; the resumed session must be newer. */
  fromGeneration?: number
  switchedAt?: number
  /** Accounts this pane left in earlier cycles, skipped until their reset
   *  (no ping-pong). Survives `reset`. */
  leftAccounts: MemberId[]
  /** After a failed switch: no new automatic attempt for this account until
   *  its window resets or the user picks. Survives `reset`. */
  suppressedFor?: MemberId
  /** After cancellation, notification or failure. Past it, with no live
   *  block, suppression lifts even on an account with no usage samples.
   *  Survives `reset` like `suppressedFor`. */
  suppressedUntil?: number
  /** SWA-115: epoch ms the wait ends (earliest reset + grace). */
  resumeAt?: number
  waitingSince?: number
  waitMode?: 'resume' | 'notify'
  lastError?: string
  /** SWA-116: user paused rotation for this pane. Survives `reset`. */
  paused: boolean
  /** SWA-116: members skipped for this cycle only ("Skip this account"). */
  skipped: MemberId[]
  /** SWA-114: cycleKey of the last rotation started (threshold, hard limit
   *  or block). Survives `reset`: one rotation per cycle, also after a
   *  failed switch or a cancelled wait. */
  lastRotationCycle?: string
  /** SWA-114: when the last switch applied. Survives `reset`; a new
   *  threshold notice needs a usage sample newer than this
   *  (`thresholdSampleFresh`), or the old account's number would arm it. */
  lastSwitchedAt?: number
  /** SWA-114: the resumed session reported in (phase `switching`). */
  resumedAt?: number
  /** The id the resumed conversation continues under when Claude copied it
   *  for another login. `sessionId` stays the original: the handoff folder
   *  is named after it. */
  copiedSessionId?: string
  /** The source or resumed agent already took up work. This survives a
   *  queued move falling back to a reset wait with a new start time. */
  continued?: boolean
  /** Newest observed work, so a delayed older limit cannot rearm it. */
  continuedAt?: number
  /** SWA-114: the target was re-picked once after `target-unavailable`. */
  repicked?: boolean
  /** SWA-119: phase `idle`, the threshold is crossed but no other member is
   *  usable, so the pane keeps working. Shown in the header; cleared once
   *  that no longer holds. Not kept by `reset`. */
  stuck?: { cycleKey: string; earliestFree?: number }
  /** SWA-119: cycleKey of the last "no free account" notification, one per
   *  cycle. Survives `reset`. */
  lastStuckCycle?: string
}

/** Allowed phase moves. `idle` is always reachable (cancel/failure). */
const NEXT: Record<RotationPhase, readonly RotationPhase[]> = {
  idle: ['preparing', 'waiting-idle', 'waiting-reset'],
  preparing: ['waiting-idle', 'waiting-reset', 'idle'],
  'waiting-idle': ['switching', 'waiting-reset', 'idle'],
  switching: ['idle', 'waiting-reset'],
  'waiting-reset': ['waiting-idle', 'idle']
}

export function canTransition(from: RotationPhase, to: RotationPhase): boolean {
  return from === to ? false : NEXT[from].includes(to)
}

export function initialRotation(poolId: string, fromAccount: MemberId, now: number): PoolRotation {
  return { poolId, phase: 'idle', phaseAt: now, fromAccount, leftAccounts: [], paused: false, skipped: [] }
}

/** Back to idle after a cycle ends: keeps what must outlive a cycle
 *  (pause, notice cycle, ping-pong memory, suppression), drops the rest. */
export function resetRotation(r: PoolRotation, now: number, fromAccount: MemberId = r.fromAccount): PoolRotation {
  return {
    ...initialRotation(r.poolId, fromAccount, now),
    paused: r.paused,
    lastNoticeCycle: r.lastNoticeCycle,
    lastStuckCycle: r.lastStuckCycle,
    leftAccounts: r.leftAccounts,
    suppressedFor: r.suppressedFor,
    suppressedUntil: r.suppressedUntil,
    lastRotationCycle: r.lastRotationCycle,
    lastSwitchedAt: r.lastSwitchedAt,
    reason: r.reason,
    sessionId: r.sessionId,
    spawnId: r.spawnId
  }
}

/** Moves the phase if allowed; otherwise returns the state unchanged (the
 *  caller compares by identity). */
export function withPhase(r: PoolRotation, to: RotationPhase, now: number, patch: Partial<PoolRotation> = {}): PoolRotation {
  if (!canTransition(r.phase, to)) return r
  return { ...r, ...patch, phase: to, phaseAt: now }
}

export function cycleKeyFor(account: MemberId, window: string, resetsAt: number | undefined): string {
  return `${account ?? ''}|${window}|${resetsAt ?? 'none'}`
}

/** Members a lookup should hide this cycle, so `nextPoolAccount` passes them by. */
export function isSkipped(r: Pick<PoolRotation, 'skipped' | 'leftAccounts'> | undefined, member: MemberId): boolean {
  if (r === undefined) return false
  return r.skipped.includes(member) || r.leftAccounts.includes(member)
}

/** SWA-114 ping-pong guard for the threshold trigger (SWA-113): right after
 *  a switch the usage store may still hold the new account's old sample,
 *  so only a sample taken after the switch may arm a notice. */
export function thresholdSampleFresh(r: Pick<PoolRotation, 'lastSwitchedAt'> | undefined, sampleAtMs: number | undefined): boolean {
  if (r?.lastSwitchedAt === undefined) return true
  return sampleAtMs !== undefined && sampleAtMs > r.lastSwitchedAt
}
