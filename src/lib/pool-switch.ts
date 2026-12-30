/**
 * Account pool switch (SWA-114): pure decisions behind
 * `TerminalPane/pool-rotation-runtime.ts`. The runtime gathers one
 * `RotationSnapshot` per pooled pane (rotation entry, agent state, queued
 * switch, the pane's account and the pool's next member) and applies the
 * action; every rule that decides WHEN a pane moves lives here.
 *
 * Rules (shared brief, user decisions 2026-12-11):
 * - Never interrupt a turn: the move is queued on the SWA-110 path, whose
 *   gate waits for a settled idle; this module only decides that it is time
 *   to queue.
 * - `preparing` (SWA-113's wrap-up notice) moves on only after the notice was
 *   delivered AND the turn that followed it ended; a notice that never got
 *   out within `NOTICE_FALLBACK_MS` of an idle pane goes on without handoffs.
 * - One rotation per cycle (`lastRotationCycle`), never a retry loop.
 * - A block on the pane's account (another pane hit the hard limit) moves it
 *   straight to the queue: the notice would only burn a turn that fails.
 */
import type { AgentEngineState } from '@/lib/agent-state/types'
import { SWITCH_IDLE_DWELL_MS } from '@/lib/account-switch'
import type { MemberState, NextAccount } from '@/lib/account-pool'
import { cycleKeyFor, type MemberId, type PoolRotation, type RotationTrigger } from '@/lib/pool-rotation'
import { timeZoneCode, type LimitReset, type LimitWindow } from '@/tauri/agent-state'

const HOUR = 3_600_000
const DAY = 24 * HOUR

/** Fallback when the hint and the usage sample say nothing. */
const WINDOW_MS: Record<LimitWindow, number> = { 'five-hour': 5 * HOUR, weekly: 7 * DAY }
/** No block outlives a weekly window plus slack, whatever a hint says. */
export const MAX_BLOCK_MS = 8 * DAY
/** preparing without a delivered notice: go on without handoffs after this. */
export const NOTICE_FALLBACK_MS = 3 * 60_000
/** switching: the resumed session must report in within this. */
export const SESSION_WAIT_MS = 120_000

/**
 * Epoch ms the limit lifts. The printed hint is in the local clock: the
 * next plausible local occurrence of that time. A rounded minute can
 * straddle now, so prefer a precise usage reset over rolling it a day/year.
 * A hint from another time zone, or an invalid calendar date, falls back
 * to the usage reset or a whole window from now. Capped at `MAX_BLOCK_MS`.
 */
export function resolveLimitReset(reset: LimitReset | undefined, window: LimitWindow, usageResetsAtSec: number | null | undefined, now: number): number {
  const cap = now + MAX_BLOCK_MS
  const usage = usageResetsAtSec && usageResetsAtSec * 1000 > now ? usageResetsAtSec * 1000 : undefined
  // A verified, precise boundary wins over a rounded local clock, including
  // during the repeated hour at the end of daylight saving time.
  if (usage && usage <= now + WINDOW_MS[window] + 60_000) return usage
  if (reset !== undefined && (reset.timeZoneCode === undefined ||
      reset.timeZoneCode === timeZoneCode(Intl.DateTimeFormat().resolvedOptions().timeZone)) &&
      (reset.month === undefined) === (reset.day === undefined) &&
      Number.isInteger(reset.hour) && reset.hour >= 0 && reset.hour < 24 &&
      Number.isInteger(reset.minute) && reset.minute >= 0 && reset.minute < 60) {
    const at = new Date(now)
    const dated = reset.month !== undefined && reset.day !== undefined
    const occurrence = (offset: number): number => {
      const date = dated
        ? new Date(at.getFullYear() + offset, reset.month! - 1, reset.day!, reset.hour, reset.minute)
        : new Date(at.getFullYear(), at.getMonth(), at.getDate() + offset, reset.hour, reset.minute)
      if (dated && (date.getMonth() + 1 !== reset.month || date.getDate() !== reset.day)) return NaN
      return date.getHours() === reset.hour && date.getMinutes() === reset.minute ? date.getTime() : NaN
    }
    const first = occurrence(0)
    if (first <= now && now < first + 60_000) return first + 60_000
    const candidate = first > now ? first : occurrence(1)
    if (candidate > now && candidate <= now + WINDOW_MS[window] + HOUR) {
      return candidate
    }
  }
  return Math.min(usage ?? now + WINDOW_MS[window], cap)
}

/** cycleKey of a hard limit / block: same shape as the threshold key. The
 *  window is left out on purpose: a block (another pane's hard limit) does
 *  not know it, and the pane that hit the limit and every pane moved off the
 *  block must agree on ONE cycle per account and reset — or cancelling the
 *  wait would start the "same" cycle again under the other name. */
export const limitCycleKey = (account: MemberId, untilMs: number): string =>
  cycleKeyFor(account, 'limit', Math.round(untilMs / 1000))

export interface RotationSnapshot {
  r: PoolRotation
  now: number
  agentState?: AgentEngineState
  agentSinceMs?: number
  /** A pool switch is queued for the pane (any hold). */
  pendingPool: boolean
  /** Target of that queued pool switch (`null` = default profile). */
  pendingPoolTo?: MemberId
  /** The user queued a switch: theirs wins, the pool stays out. */
  pendingUser: boolean
  /** The pane's account, `null` = default profile. */
  current: MemberId
  /** Epoch ms of a live block on `current`, if any. */
  currentBlockedUntil?: number
  /** `nextPoolAccount` with this cycle's skipped/left members hidden. */
  next: NextAccount
  whenExhausted: 'resume' | 'notify'
}

export type RotationAction =
  | { kind: 'none' }
  /** setPhase('waiting-idle', patch) and queue the switch to `target`.
   *  `dropPending`: the queued pool switch goes to a member the user skipped
   *  since; drop it first (the queue call replaces it anyway, a wait does not). */
  | { kind: 'queue'; target: MemberId; patch: Partial<PoolRotation>; dropPending?: boolean }
  /** Phase is already waiting-idle with a target; only the queue is missing. */
  | { kind: 'requeue'; target: MemberId }
  /** No member free: setPhase('waiting-reset', patch); SWA-115 takes over. */
  | { kind: 'wait-reset'; patch: Partial<PoolRotation>; dropPending?: boolean }
  /** switching: the resumed session is up, send the continue prompt, reset. */
  | { kind: 'deliver' }
  /** switching: no session hook in time, reset without a prompt. */
  | { kind: 'timeout'; resumed: boolean }
  | { kind: 'notice-timeout' }
  /** The cycle already rotated once: end it without a second rotation. */
  | { kind: 'reset' }

/**
 * `waiting-idle`: the switch is queued, or must be. A target the user
 * skipped since ("Skip" in the pane menu) is dropped and the next member
 * picked (the skipped one is hidden from `next`); a phase left without a
 * target (skip, or a target cleared elsewhere) never sits there forever: it
 * re-picks too, and with nobody free it waits for a reset.
 */
function decideWaitingIdle(s: RotationSnapshot): RotationAction {
  const { r } = s
  if (s.pendingUser) return { kind: 'none' }
  const stale = s.pendingPool && s.pendingPoolTo !== undefined && r.skipped.includes(s.pendingPoolTo)
  if (s.pendingPool && !stale) return { kind: 'none' }
  if (r.target !== undefined && !r.skipped.includes(r.target)) return stale ? { kind: 'queue', target: r.target, patch: {}, dropPending: true } : { kind: 'requeue', target: r.target }
  const drop = stale ? { dropPending: true } : {}
  if (s.next.account !== undefined) return { kind: 'queue', target: s.next.account, patch: { target: s.next.account }, ...drop }
  return { kind: 'wait-reset', patch: waitAfresh(s), ...drop }
}

/**
 * A wait (re-)entered from `waiting-idle`: that phase may have come out of an
 * earlier wait (SWA-115 sets a target when due) and still carry its
 * `resumeAt`, which is past by now — SWA-115 would call the new wait due at
 * once. Clearing it makes SWA-115 compute it again from the members.
 */
const waitAfresh = (s: Pick<RotationSnapshot, 'now' | 'whenExhausted'>): Partial<PoolRotation> => ({
  target: undefined,
  resumeAt: undefined,
  waitingSince: s.now,
  waitMode: s.whenExhausted
})

/**
 * The runner dropped a pool switch as `target-unavailable` because the user
 * skipped that target while it was queued ("Skip" in the pane menu). That is
 * the user's choice, not a failed target: re-pick like `waiting-idle` does
 * after a Skip, without spending `repicked` (the one re-pick after a target
 * that really turned unavailable), so a free member is still reached.
 */
export function afterSkippedTarget(s: RotationSnapshot): RotationAction {
  if (s.r.paused) return { kind: 'none' }
  // The runner already took the queued switch off the queue.
  return decideWaitingIdle({ ...s, pendingPool: false, pendingPoolTo: undefined })
}

const settledIdle = (s: RotationSnapshot): boolean =>
  s.agentState === 'idle' && s.agentSinceMs !== undefined && s.now - s.agentSinceMs >= SWITCH_IDLE_DWELL_MS

/** Starts the move of a cycle: queue to the next member, or wait. */
export function startCycle(
  s: Pick<RotationSnapshot, 'now' | 'next' | 'whenExhausted'>,
  trigger: RotationTrigger,
  cycleKey: string | undefined,
  handoffs: PoolRotation['handoffs']
): RotationAction {
  // No key (manual move outside a cycle): the last rotated cycle stays on record.
  const base: Partial<PoolRotation> = cycleKey === undefined ? { trigger, handoffs } : { trigger, handoffs, cycleKey, lastRotationCycle: cycleKey }
  if (s.next.account !== undefined) return { kind: 'queue', target: s.next.account, patch: { ...base, target: s.next.account } }
  return { kind: 'wait-reset', patch: { ...base, target: undefined, waitingSince: s.now, waitMode: s.whenExhausted } }
}

/** Handoffs of a notice that went out: the dir counts only when SWA-113 set it. */
const noticeHandoffs = (r: PoolRotation): PoolRotation['handoffs'] => r.handoffs ?? (r.handoffDir ? 'written' : 'none')

/**
 * Is a queued pool switch leaving a limited account (`waiveHolds`)? Only
 * when the cycle's own trigger is hard-limit/blocked (`trigger` is cleared by
 * `resetRotation`, so it never outlives its cycle) AND the source account
 * still has a live block, so it cannot run a turn (lead decision
 * 2026-12-17). A pane on a blocked account rotating for another reason keeps
 * the normal holds.
 */
export function isLimitedSwitch(trigger: RotationTrigger | undefined, fromBlockedUntil: number | undefined, now: number): boolean {
  if (trigger !== 'hard-limit' && trigger !== 'blocked') return false
  return fromBlockedUntil !== undefined && fromBlockedUntil > now
}

export function decideRotation(s: RotationSnapshot): RotationAction {
  const { r, now } = s
  if (r.phase === 'switching') {
    // The switch already applied: finish it even if the user paused since.
    if (r.resumedAt !== undefined && s.agentState === 'idle') return { kind: 'deliver' }
    const since = r.resumedAt ?? r.switchedAt ?? r.phaseAt
    return now - since > SESSION_WAIT_MS ? { kind: 'timeout', resumed: r.resumedAt !== undefined } : { kind: 'none' }
  }
  if (r.paused) return { kind: 'none' }
  if (r.phase === 'waiting-idle') return decideWaitingIdle(s)
  if (r.phase !== 'idle' && r.phase !== 'preparing') return { kind: 'none' }
  if (s.pendingUser) return { kind: 'none' }
  // A failed switch off this account: no automatic attempt until its window
  // resets (the runtime clears the mark) or the user picks another account.
  if (r.suppressedFor !== undefined && r.suppressedFor === s.current) return r.phase === 'preparing' ? { kind: 'reset' } : { kind: 'none' }
  if (s.currentBlockedUntil !== undefined && s.currentBlockedUntil > now) {
    const key = limitCycleKey(s.current, s.currentBlockedUntil)
    if (key !== r.lastRotationCycle) {
      // A notice already out may have left work half done; otherwise the
      // pane just runs on elsewhere until the user types.
      const handoffs = r.phase === 'preparing' && r.noticeAt !== undefined ? noticeHandoffs(r) : 'not-needed'
      return startCycle(s, 'blocked', key, handoffs)
    }
  }
  if (r.phase !== 'preparing') return { kind: 'none' }
  if (r.cycleKey !== undefined && r.cycleKey === r.lastRotationCycle) return { kind: 'reset' }
  if (r.noticeAt !== undefined) {
    // The turn the notice started must be over: an idle stamped after it.
    if (settledIdle(s) && (s.agentSinceMs as number) > r.noticeAt) return startCycle(s, r.trigger ?? 'threshold', r.cycleKey, noticeHandoffs(r))
    if (settledIdle(s) && now - r.noticeAt >= NOTICE_FALLBACK_MS) return { kind: 'notice-timeout' }
    return { kind: 'none' }
  }
  if (settledIdle(s) && now - r.phaseAt > NOTICE_FALLBACK_MS) return startCycle(s, r.trigger ?? 'threshold', r.cycleKey, 'none')
  return { kind: 'none' }
}

/**
 * A hard limit in this pane: the account is blocked by the caller; this
 * decides the pane's own move. A cycle already moving keeps going; a
 * `preparing` one is replaced (its notice can no longer run).
 */
export function decideHardLimit(s: RotationSnapshot, untilMs: number): RotationAction {
  const { r } = s
  if (r.paused || s.pendingUser) return { kind: 'none' }
  if (r.phase !== 'idle' && r.phase !== 'preparing') return { kind: 'none' }
  if (r.suppressedFor !== undefined && r.suppressedFor === s.current) return { kind: 'none' }
  const key = limitCycleKey(s.current, untilMs)
  if (key === r.lastRotationCycle) return { kind: 'none' }
  const handoffs = r.phase === 'preparing' && r.noticeAt !== undefined ? noticeHandoffs(r) : 'none'
  return startCycle(s, 'hard-limit', key, handoffs)
}

/**
 * "Switch now" from the pane menu (SWA-116): skips the notice and threshold
 * waits, never a running turn or an open question, and only moves when a
 * member is free. Paused or suppressed panes may move: the user asked.
 */
export function decideSwitchNow(s: RotationSnapshot): RotationAction {
  const { r } = s
  // The queued transfer gate waits for idle. Silently ignoring the request
  // here would lose a confirmed phone or desktop action on a busy pane.
  if (s.pendingUser) return { kind: 'none' }
  if (r.phase === 'switching' || r.phase === 'waiting-idle' || s.next.account === undefined) return { kind: 'none' }
  const handoffs = r.phase === 'preparing' && r.noticeAt !== undefined ? noticeHandoffs(r) : 'not-needed'
  return startCycle(s, 'manual', r.phase === 'preparing' ? r.cycleKey : undefined, handoffs)
}

/** The queued target turned unavailable before the switch ran: one re-pick
 *  (the failed target hidden for the rest of the cycle), then the wait. */
export function afterTargetUnavailable(s: Pick<RotationSnapshot, 'r' | 'now' | 'next' | 'whenExhausted'>, failed: MemberId): RotationAction {
  const { r } = s
  if (!r.repicked && s.next.account !== undefined && s.next.account !== failed) {
    return { kind: 'queue', target: s.next.account, patch: { target: s.next.account, repicked: true } }
  }
  return { kind: 'wait-reset', patch: waitAfresh(s) }
}

/** Has the resumed session of a `switching` pane reported in? Only a hook
 *  from a NEWER pty generation counts: the old CLI may still post one while
 *  it shuts down. */
export function sessionResumed(r: PoolRotation | undefined, generation: number | undefined): boolean {
  if (r === undefined || r.phase !== 'switching' || r.resumedAt !== undefined || generation === undefined) return false
  return r.fromGeneration !== undefined && generation === r.fromGeneration + 1
}

/**
 * Does the pane's suppression end? The old lifts stay: the pane runs on
 * another account, or the suppressed one reads `available` again. A
 * suppression from "Cancel wait" also carries the wait's reset time: an
 * account without usage samples stays `unknown` forever, so once that time
 * passed and no block on it is live, it lifts too.
 */
export function suppressionLifts(
  r: Pick<PoolRotation, 'suppressedFor' | 'suppressedUntil'>,
  c: { current: MemberId; state: MemberState | undefined; blockedUntil: number | undefined; now: number }
): boolean {
  if (r.suppressedFor === undefined) return false
  if (r.suppressedFor !== c.current || c.state === 'available') return true
  const blockLive = c.blockedUntil !== undefined && c.blockedUntil > c.now
  return r.suppressedUntil !== undefined && c.now >= r.suppressedUntil && !blockLive
}

/** After the known reasons expire, a partially sampled account is a
 *  fallback again. An idle account may never receive a complete sample. */
export function pruneLeftAccounts(left: readonly MemberId[], stateOf: (m: MemberId) => MemberState | undefined): MemberId[] {
  return left.filter((m) => stateOf(m) === 'unavailable')
}
