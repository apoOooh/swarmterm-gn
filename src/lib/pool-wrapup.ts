/**
 * Account pool wrap-up notice (SWA-113): when the agent of a pooled Claude
 * pane is told to finish up before its session moves to the next account.
 * Pure rules; `components/TerminalPane/pool-wrapup-runtime.ts` feeds them
 * from the stores, Rust (`pool_wrapup.rs`) owns the folder and the text.
 *
 * User decisions (2026-12-11): either usage window counts, one notice per
 * cycle (`lastNoticeCycle` survives `resetRotation`), and no next account
 * means no notice at all — the pane simply keeps working. An `unknown`
 * member counts as a next account (`nextPoolAccount` ranks it last).
 */
import type { AccountPool } from '@/tauri/accounts'
import { nextPoolAccount, type MemberLookup } from './account-pool'
import { usageWindow, type AccountUsage, type UsageWindow } from './account-usage'
import { cycleKeyFor, isSkipped, type MemberId, type PoolRotation } from './pool-rotation'

export type UsageWindowName = 'five-hour' | 'seven-day'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function crossed(w: UsageWindow | null | undefined, threshold: number, nowMs: number): boolean {
  if (!w || !Number.isFinite(w.pct) || w.pct < 0 || w.pct > 100) return false
  // Past its reset the real number restarted near 0: a stale sample must
  // not start a cycle that is already over.
  if (w.resetsAt && w.resetsAt * 1000 <= nowMs) return false
  return w.pct >= threshold
}

/** The first window (five-hour before weekly) at or above `threshold`. */
export function crossedWindow(usage: AccountUsage | undefined, threshold: number, nowMs: number): { window: UsageWindowName; resetsAt?: number } | undefined {
  if (crossed(usageWindow(usage, 'fiveHour', nowMs), threshold, nowMs)) return { window: 'five-hour', resetsAt: usage?.fiveHour?.resetsAt ?? undefined }
  if (crossed(usageWindow(usage, 'sevenDay', nowMs), threshold, nowMs)) return { window: 'seven-day', resetsAt: usage?.sevenDay?.resetsAt ?? undefined }
  return undefined
}

export function usageCycleKey(account: MemberId, hit: NonNullable<ReturnType<typeof crossedWindow>>, usage?: AccountUsage): string {
  const key = cycleKeyFor(account, hit.window, hit.resetsAt)
  const w = hit.window === 'five-hour' ? usage?.fiveHour : usage?.sevenDay
  return hit.resetsAt || !w ? key : `${key}:${w.cycleAt ?? w.sampledAt ?? usage?.at}`
}

/** A member lookup that hides the members this cycle passes by ("Skip"
 *  and the accounts the pane already left), so `nextPoolAccount` skips them. */
export function lookupWithout(lookup: MemberLookup, rotation: Pick<PoolRotation, 'skipped' | 'leftAccounts'> | undefined): MemberLookup {
  return (member) => (isSkipped(rotation, member) ? undefined : lookup(member))
}

export interface ArmCheck {
  pool: AccountPool
  /** The pane's current account (`null` = default profile). */
  account: MemberId
  agentId: string
  sessionId?: string
  spawnId?: string
  rotation?: PoolRotation
  /** Usage sample of `account` (account-usage-store). */
  usage?: AccountUsage
  /** `currentMemberLookup(pool)`; skips are applied here. */
  lookup: MemberLookup
  nowMs: number
}

/**
 * What the threshold means for the pane right now:
 * - `arm`: crossed, a next member exists → arm the wrap-up notice;
 * - `stuck` (SWA-119): crossed, but no other member is usable (all full,
 *   skipped or left this cycle). The pane keeps working (decision
 *   2026-12-11); the runtime only shows it, so a full pool is never silent.
 *   `earliestFree` = when any member, the current one included, frees up;
 * - `null`: nothing to do or to show.
 * Session and spawn id gate only `arm` (the notice needs them); showing a
 * full pool does not.
 */
export type ArmVerdict =
  | { kind: 'arm'; cycleKey: string }
  | { kind: 'stuck'; cycleKey: string; earliestFree?: number }

export function armVerdict(c: ArmCheck): ArmVerdict | null {
  const r = c.rotation
  if (r === undefined || r.phase !== 'idle' || r.paused) return null
  if (c.agentId !== 'claude-code') return null
  const hit = crossedWindow(c.usage, c.pool.threshold, c.nowMs)
  if (hit === undefined) return null
  const cycleKey = usageCycleKey(c.account, hit, c.usage)
  if (cycleKey === r.lastNoticeCycle) return null
  // SWA-114 fields, read through a narrow optional view so this card does
  // not own them: a failed switch suppresses this account, a cycle that
  // already rotated never rotates again, and after a switch only a sample
  // taken on the new account may start a cycle (the old account's numbers
  // linger in the store until the next status line).
  const r114 = r as PoolRotation & { lastRotationCycle?: string; lastSwitchedAt?: number }
  if (r.suppressedFor !== undefined && r.suppressedFor === c.account) return null
  if (cycleKey === r114.lastRotationCycle) return null
  const observedAt = c.usage?.[hit.window === 'five-hour' ? 'fiveHour' : 'sevenDay']?.sampledAt ?? c.usage?.at
  if (r114.lastSwitchedAt !== undefined && !(observedAt !== undefined && observedAt > r114.lastSwitchedAt)) return null
  const next = nextPoolAccount(c.pool, c.account, lookupWithout(c.lookup, r), c.nowMs)
  if (next.account === undefined) return next.earliestFree === undefined ? { kind: 'stuck', cycleKey } : { kind: 'stuck', cycleKey, earliestFree: next.earliestFree }
  if (c.spawnId === undefined || c.sessionId === undefined || !UUID.test(c.sessionId)) return null
  return { kind: 'arm', cycleKey }
}

/** The cycle to arm the notice for, or `null` when the pane keeps working. */
export function shouldArm(c: ArmCheck): { cycleKey: string } | null {
  const v = armVerdict(c)
  return v?.kind === 'arm' ? { cycleKey: v.cycleKey } : null
}
