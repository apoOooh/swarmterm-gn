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
import type { AccountUsage, UsageWindow } from './account-usage'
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
  if (crossed(usage?.fiveHour, threshold, nowMs)) return { window: 'five-hour', resetsAt: usage?.fiveHour?.resetsAt ?? undefined }
  if (crossed(usage?.sevenDay, threshold, nowMs)) return { window: 'seven-day', resetsAt: usage?.sevenDay?.resetsAt ?? undefined }
  return undefined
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

/** The cycle to arm the notice for, or `null` when the pane keeps working. */
export function shouldArm(c: ArmCheck): { cycleKey: string } | null {
  const r = c.rotation
  if (r === undefined || r.phase !== 'idle' || r.paused) return null
  if (c.agentId !== 'claude-code' || c.spawnId === undefined) return null
  if (c.sessionId === undefined || !UUID.test(c.sessionId)) return null
  const hit = crossedWindow(c.usage, c.pool.threshold, c.nowMs)
  if (hit === undefined) return null
  const cycleKey = cycleKeyFor(c.account, hit.window, hit.resetsAt)
  if (cycleKey === r.lastNoticeCycle) return null
  // SWA-114 fields, read through a narrow optional view so this card does
  // not own them: a failed switch suppresses this account, a cycle that
  // already rotated never rotates again, and after a switch only a sample
  // taken on the new account may start a cycle (the old account's numbers
  // linger in the store until the next status line).
  const r114 = r as PoolRotation & { lastRotationCycle?: string; lastSwitchedAt?: number }
  if (r.suppressedFor !== undefined && r.suppressedFor === c.account) return null
  if (cycleKey === r114.lastRotationCycle) return null
  if (r114.lastSwitchedAt !== undefined && !(c.usage !== undefined && c.usage.at > r114.lastSwitchedAt)) return null
  const next = nextPoolAccount(c.pool, c.account, lookupWithout(c.lookup, r), c.nowMs)
  return next.account === undefined ? null : { cycleKey }
}
