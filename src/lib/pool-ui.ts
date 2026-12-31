/**
 * Pane-side view of the account pool (SWA-116): header texts and which pool
 * items the account menu offers. Pure — the header only renders these, and
 * the menu only calls the rotation store's actions (the runtimes of
 * SWA-113/114/115 own every phase move).
 */
import type { AccountPool } from '@/tauri/accounts'
import { dropExpiredWindows, type AccountUsage } from './account-usage'
import { memberAvailability, nextPoolAccount, type MemberLookup } from './account-pool'
import { boundReleases, holdCopy, holdShort, LIMITED_HOLD_MAX_MS, type SwitchHold } from './account-switch'
import { isSkipped, type MemberId, type PoolRotation, type RotationPhase } from './pool-rotation'

const pad = (n: number): string => String(n).padStart(2, '0')
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** Local `HH:MM`, with the weekday when it is not today (a weekly reset). */
export function resumeTime(resumeAt: number, now: number): string {
  const at = new Date(resumeAt)
  const today = new Date(now)
  const hm = `${pad(at.getHours())}:${pad(at.getMinutes())}`
  const sameDay = at.getFullYear() === today.getFullYear() && at.getMonth() === today.getMonth() && at.getDate() === today.getDate()
  return sameDay ? hm : `${WEEKDAYS[at.getDay()]} ${hm}`
}

/** Header text of a phase; `undefined` = no chip (idle). */
export function phaseLabel(phase: RotationPhase, resumeAt: number | undefined, now: number): string | undefined {
  switch (phase) {
    case 'idle': return undefined
    case 'preparing': return 'Preparing'
    case 'waiting-idle': return 'Waiting for idle'
    case 'switching': return 'Switching'
    // SWA-115 fills `resumeAt` once it knows the earliest reset.
    case 'waiting-reset': return resumeAt === undefined ? 'Waiting for reset' : `Resumes ${resumeTime(resumeAt, now)}`
  }
}

export type PhaseTone = 'amber' | 'primary' | 'muted'

export interface PhaseChip { label: string; tone: PhaseTone; title: string }

/** Why a `waiting-idle` switch still waits: the queued switch's latest hold
 *  (pending-switch store) and the pane's running subagents. `forcedAt`: a
 *  limited switch's bound (queuedAt + `LIMITED_HOLD_MAX_MS`), after which
 *  stale agent-state holds no longer count (`waiveHolds`). */
export interface WaitHold { hold: SwitchHold | null; subagents: number; forcedAt?: number }

/** The phase chip beside the account chip; `undefined` while nothing happens.
 *  In `waiting-idle` the chip names the current hold (`wait`). */
export function phaseChip(rotation: PoolRotation | undefined, now: number, wait?: WaitHold): PhaseChip | undefined {
  if (rotation === undefined) return undefined
  if (rotation.paused && rotation.phase !== 'switching') return { label: 'Paused', tone: 'muted', title: 'Pool rotation paused for this pane' }
  const label = rotation.phase === 'waiting-reset' && rotation.waitMode === 'notify' && rotation.resumeAt !== undefined
    ? `Notify ${resumeTime(rotation.resumeAt, now)}`
    : phaseLabel(rotation.phase, rotation.resumeAt, now)
  if (label === undefined) {
    // SWA-119: a full pool must not look like a pool that does nothing.
    if (rotation.phase === 'idle' && rotation.stuck !== undefined) {
      const free = rotation.stuck.earliestFree
      return {
        label: 'No free account',
        tone: 'amber',
        title: 'Account pool: above the threshold, but every other pool account is used up; the pane keeps working on this account.' +
          (free === undefined ? '' : ` Next free: ${resumeTime(free, now)}`)
      }
    }
    return undefined
  }
  const tone: PhaseTone = rotation.phase === 'switching' ? 'primary' : rotation.phase === 'waiting-reset' ? 'muted' : 'amber'
  const title = {
    preparing: 'Account pool: the agent was asked to wrap up before the next account',
    'waiting-idle': 'Account pool: the switch waits until the agent is idle',
    switching: 'Account pool: switching the subscription',
    'waiting-reset': rotation.waitMode === 'notify'
      ? 'Account pool: every account is used up; you are notified when one is free'
      : 'Account pool: every account is used up; the pane continues after the reset',
    idle: ''
  }[rotation.phase]
  if (rotation.phase === 'waiting-idle' && wait?.hold != null) {
    const waitLabel = `Waiting: ${holdShort(wait.hold, wait.subagents)}`
    const copy = `${title}. ${holdCopy(wait.hold)}`
    if (wait.forcedAt !== undefined && boundReleases(wait.hold)) {
      const min = Math.max(0, Math.ceil((wait.forcedAt - now) / 60_000))
      return {
        label: `${waitLabel} · recheck ${min === 0 ? 'now' : `in ${min} min`}`,
        tone,
        title: `${copy} After ${Math.round(LIMITED_HOLD_MAX_MS / 60_000)} minutes the switch requires an empty message field to override a stale status. A dialog, draft, typing or a hidden pane still holds it.`
      }
    }
    return { label: waitLabel, tone, title: copy }
  }
  return { label, tone, title }
}

/** Account chip text of a pooled pane: `Pool › Account`. */
export function poolAccountLabel(poolName: string | undefined, account: string): string {
  return poolName === undefined ? account : `${poolName} › ${account}`
}

/** `5h 72% · 7d 40%` from a live sample; `undefined` without one. */
export function usageCompact(sample: AccountUsage | undefined, now: number): string | undefined {
  const live = sample && dropExpiredWindows(sample, now)
  if (!live) return undefined
  const parts: string[] = []
  if (live.fiveHour) parts.push(`5h ${Math.round(live.fiveHour.pct)}%`)
  if (live.sevenDay) parts.push(`7d ${Math.round(live.sevenDay.pct)}%`)
  return parts.join(' · ')
}

/**
 * The account "Skip" and "Switch now" refer to: the cycle's chosen target,
 * else the next member the pool would pick, with skipped and left members
 * hidden the way the runtimes hide them. `undefined` = no next account.
 */
export function menuNextTarget(
  pool: AccountPool,
  current: MemberId,
  rotation: PoolRotation | undefined,
  lookup: MemberLookup,
  now: number
): MemberId | undefined {
  if (rotation?.target !== undefined) return rotation.target
  const visible: MemberLookup = member => (isSkipped(rotation, member) ? undefined : lookup(member))
  return nextPoolAccount(pool, current, visible, now).account
}

/**
 * SWA-119: why "Skip" / "Switch now" have no account to name, so a greyed
 * item says so instead of looking broken. Order: a pool without another
 * member, then members this pane just left (hidden until their reset, the
 * usual case right after a switch in a two-account pool), then members the
 * user skipped this cycle, else every other member is full.
 */
export type NoTargetReason =
  | { kind: 'alone' }
  | { kind: 'left'; member: MemberId; until?: number }
  | { kind: 'skipped'; member: MemberId }
  | { kind: 'full'; until?: number }

export function noTargetReason(
  pool: AccountPool,
  current: MemberId,
  rotation: PoolRotation | undefined,
  lookup: MemberLookup,
  now: number
): NoTargetReason | undefined {
  if (menuNextTarget(pool, current, rotation, lookup, now) !== undefined) return undefined
  const others = pool.members.filter(m => m !== current && lookup(m) !== undefined)
  if (others.length === 0) return { kind: 'alone' }
  const left = others.find(m => rotation?.leftAccounts.includes(m))
  if (left !== undefined) {
    const input = lookup(left)
    const until = input && memberAvailability(input, pool.threshold, now).until
    return until === undefined ? { kind: 'left', member: left } : { kind: 'left', member: left, until }
  }
  const skipped = others.find(m => rotation?.skipped.includes(m))
  if (skipped !== undefined) return { kind: 'skipped', member: skipped }
  const free = nextPoolAccount(pool, current, lookup, now).earliestFree
  return free === undefined ? { kind: 'full' } : { kind: 'full', until: free }
}

/** Short menu text for a `NoTargetReason`; `nameOf` turns a member into its label. */
export function noTargetText(r: NoTargetReason, nameOf: (m: MemberId) => string, now: number): string {
  switch (r.kind) {
    case 'alone': return 'no other account in the pool'
    case 'left': return r.until === undefined ? `${nameOf(r.member)} just left, skipped until its reset` : `${nameOf(r.member)} just left, skipped until ${resumeTime(r.until, now)}`
    case 'skipped': return `${nameOf(r.member)} skipped this cycle`
    case 'full': return r.until === undefined ? 'no other account free' : `no other account free until ${resumeTime(r.until, now)}`
  }
}

export interface MenuAction { visible: boolean; enabled: boolean }

export interface PoolMenuModel {
  /** Pool picks (join / move to another pool). */
  pick: MenuAction
  leave: MenuAction
  switchNow: MenuAction
  skip: MenuAction
  /** `pause` shows "Pause rotation", `resume` "Resume rotation". */
  pause: MenuAction & { mode: 'pause' | 'resume' }
  cancelWait: MenuAction
}

const off: MenuAction = { visible: false, enabled: false }

/**
 * Which pool items the pane's account menu shows. `rotation` undefined = the
 * pane is not pooled (or its runtime has not picked it up yet); `pending` =
 * a queued subscription switch; `hasNext` = a next account exists.
 *
 * - Locked by policy: no pool picks; leaving stays possible (it only ever
 *   removes rotation) and the rotation items disappear.
 * - "Switch now" and "Skip" only make sense before the switch runs:
 *   `switching` is already doing it and `waiting-reset` has nobody to go to.
 *   In `waiting-idle` the switch is already queued, so "Switch now" is
 *   hidden: the pending-switch pill's own "Switch now" waives its holds
 *   (subagents/draft, never a running turn). "Skip" stays: it re-picks.
 *   A user's own queued pick wins over the pool, so both are disabled then.
 * - "Cancel wait" only exists while waiting for a reset.
 */
export function poolMenuModel(
  rotation: PoolRotation | undefined,
  pending: { source: 'user' | 'pool' } | undefined,
  locked: boolean,
  hasNext = true,
  /** False while a reattached pane's conversation is not proven yet. */
  movable = true
): PoolMenuModel {
  const pick: MenuAction = { visible: true, enabled: !locked }
  if (rotation === undefined) {
    return { pick, leave: off, switchNow: off, skip: off, pause: { ...off, mode: 'pause' }, cancelWait: off }
  }
  const leave: MenuAction = { visible: true, enabled: true }
  if (locked) return { pick, leave, switchNow: off, skip: off, pause: { ...off, mode: 'pause' }, cancelWait: off }
  const before = rotation.phase === 'idle' || rotation.phase === 'preparing' || rotation.phase === 'waiting-idle'
  const userPick = pending?.source === 'user'
  return {
    pick,
    leave,
    switchNow: { visible: before && rotation.phase !== 'waiting-idle' && !rotation.paused, enabled: hasNext && movable && !userPick },
    skip: { visible: before, enabled: hasNext && movable && !userPick },
    pause: { visible: true, enabled: true, mode: rotation.paused ? 'resume' : 'pause' },
    cancelWait: { visible: rotation.phase === 'waiting-reset', enabled: true }
  }
}
