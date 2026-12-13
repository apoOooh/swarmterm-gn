/**
 * Pane-side view of the account pool (SWA-116): header texts and which pool
 * items the account menu offers. Pure — the header only renders these, and
 * the menu only calls the rotation store's actions (the runtimes of
 * SWA-113/114/115 own every phase move).
 */
import type { AccountPool } from '@/tauri/accounts'
import { dropExpiredWindows, type AccountUsage } from './account-usage'
import { nextPoolAccount, type MemberLookup } from './account-pool'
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

/** The phase chip beside the account chip; `undefined` while nothing happens. */
export function phaseChip(rotation: PoolRotation | undefined, now: number): PhaseChip | undefined {
  if (rotation === undefined) return undefined
  const label = phaseLabel(rotation.phase, rotation.resumeAt, now)
  // A cycle already under way keeps showing its phase; pause only stops the
  // next one from starting.
  if (label === undefined) {
    if (rotation.paused) return { label: 'Paused', tone: 'muted', title: 'Pool rotation paused for this pane' }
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
  hasNext = true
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
    switchNow: { visible: before && rotation.phase !== 'waiting-idle' && !rotation.paused, enabled: hasNext && !userPick },
    skip: { visible: before, enabled: hasNext && !userPick },
    pause: { visible: true, enabled: true, mode: rotation.paused ? 'resume' : 'pause' },
    cancelWait: { visible: rotation.phase === 'waiting-reset', enabled: true }
  }
}
