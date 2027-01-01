/**
 * Account pool availability (SWA-111/112): which Claude profile a pooled
 * pane may move to. Pure rules over the shared per-ACCOUNT state — usage
 * from the status line (`account-usage.ts`), login state from
 * `get_account_status`, and the block a confirmed hard limit sets — so every
 * pane and every pool sees the same verdict for one account.
 *
 * User decisions (2026-12-11, `docs/decisions.md`): both windows count; a
 * sample stays valid until its reset however old it is (an unused account
 * does not grow, and the target is checked again right before a switch);
 * an expired window is free; anything only partly known is `unknown` and
 * ranks after the known-available members.
 */
import type { AccountPool } from '@/tauri/accounts'
import { POOL_WEEKLY_THRESHOLD_DEFAULT } from './account-pool-edit'
import { usageWindow, type AccountUsage, type UsageWindow } from './account-usage'
import type { LoginState } from './account-status'

export interface MemberInput {
  /** Absent = not checked yet. */
  status?: LoginState
  usage?: AccountUsage
  /** Epoch ms until which a confirmed hard limit holds the account. */
  blockedUntil?: number
}

export type MemberState = 'available' | 'unknown' | 'unavailable'
export type UnavailableReason = 'login' | 'blocked' | 'five-hour' | 'seven-day'

export interface MemberAvailability {
  state: MemberState
  /** Epoch ms when an `unavailable` member is free again; absent = unknown
   *  (login problem, or a full window without a reported reset). */
  until?: number
  reasons: UnavailableReason[]
}

/** Key of the shared block map: `''` = the default profile. */
export function blockKey(accountId: string | null | undefined): string {
  return accountId ?? ''
}

type WindowVerdict = { kind: 'free' } | { kind: 'unknown' } | { kind: 'full'; until?: number }

function windowVerdict(w: UsageWindow | null | undefined, threshold: number, nowMs: number): WindowVerdict {
  if (!w || !Number.isFinite(w.pct) || w.pct < 0 || w.pct > 100) return { kind: 'unknown' }
  const resetMs = w.resetsAt ? w.resetsAt * 1000 : undefined
  // Past its reset the real number restarted near 0, whatever it was.
  if (resetMs !== undefined && resetMs <= nowMs) return { kind: 'free' }
  return w.pct >= threshold ? { kind: 'full', until: resetMs } : { kind: 'free' }
}

export type PoolThresholds = Pick<AccountPool, 'threshold' | 'weeklyThreshold'>

export function weeklyThreshold(pool: PoolThresholds): number {
  return pool.weeklyThreshold ?? POOL_WEEKLY_THRESHOLD_DEFAULT
}

export function memberAvailability(input: MemberInput, pool: PoolThresholds | number, nowMs: number): MemberAvailability {
  const reasons: UnavailableReason[] = []
  const untils: (number | undefined)[] = []
  if (input.status === 'expired' || input.status === 'loggedOut') {
    reasons.push('login')
    untils.push(undefined)
  }
  if (input.blockedUntil !== undefined && input.blockedUntil > nowMs) {
    reasons.push('blocked')
    untils.push(input.blockedUntil)
  }
  const five = windowVerdict(usageWindow(input.usage, 'fiveHour', nowMs), typeof pool === 'number' ? pool : pool.threshold, nowMs)
  const seven = windowVerdict(usageWindow(input.usage, 'sevenDay', nowMs), typeof pool === 'number' ? pool : weeklyThreshold(pool), nowMs)
  if (five.kind === 'full') { reasons.push('five-hour'); untils.push(five.until) }
  if (seven.kind === 'full') { reasons.push('seven-day'); untils.push(seven.until) }
  if (reasons.length > 0) {
    // Free only once EVERY cause has lifted; one cause without a time
    // leaves the whole verdict without one.
    const until = untils.every((u): u is number => u !== undefined) ? Math.max(...untils) : undefined
    return until === undefined ? { state: 'unavailable', reasons } : { state: 'unavailable', until, reasons }
  }
  const known = input.status === 'connected' && five.kind === 'free' && seven.kind === 'free'
  return { state: known ? 'available' : 'unknown', reasons }
}

/**
 * SWA-119: the pool's members with a live hard-limit block, in pool order,
 * for the "Clear limit" button. A block can be stale (the limit lifted
 * early) or forged by a pane process; the user is the one who clears it.
 */
export function liveBlocks(
  members: readonly (string | null)[],
  blocks: Readonly<Record<string, number | undefined>>,
  nowMs: number
): { member: string | null; until: number }[] {
  return members.flatMap(member => {
    const until = blocks[blockKey(member)]
    return until !== undefined && until > nowMs ? [{ member, until }] : []
  })
}

/** `undefined` from the lookup = the member's profile no longer exists. */
export type MemberLookup = (member: string | null) => MemberInput | undefined

export interface NextAccount {
  /** Profile id, `null` = default profile, `undefined` = none usable. */
  account?: string | null
  state?: 'available' | 'unknown'
  /** With no usable member: the earliest time one is free again (epoch ms). */
  earliestFree?: number
}

function candidates(pool: AccountPool, lookup: MemberLookup, nowMs: number, order: (string | null)[]) {
  return order.flatMap(member => {
    const input = lookup(member)
    return input ? [{ member, verdict: memberAvailability(input, pool, nowMs) }] : []
  })
}

function pick(list: ReturnType<typeof candidates>): NextAccount {
  for (const state of ['available', 'unknown'] as const) {
    const hit = list.find(c => c.verdict.state === state)
    if (hit) return { account: hit.member, state }
  }
  const times = list.map(c => c.verdict.until).filter((u): u is number => u !== undefined)
  return times.length > 0 ? { account: undefined, earliestFree: Math.min(...times) } : { account: undefined }
}

/**
 * The member a pane on `current` (profile id, `null` = default) moves to:
 * the next one after it in pool order, wrapping, never `current` itself; a
 * current account outside the pool starts from the top. `earliestFree`
 * covers every member, the current one included — the wait for a reset
 * (SWA-115) may well end on the account the pane already uses.
 */
export function nextPoolAccount(pool: AccountPool, current: string | null, lookup: MemberLookup, nowMs: number): NextAccount {
  const at = pool.members.indexOf(current)
  const order = at < 0 ? pool.members : [...pool.members.slice(at + 1), ...pool.members.slice(0, at)]
  const result = pick(candidates(pool, lookup, nowMs, order))
  if (result.account !== undefined || at < 0) return result
  const own = lookup(current)
  const ownUntil = own ? memberAvailability(own, pool, nowMs).until : undefined
  if (ownUntil === undefined) return result
  return { account: undefined, earliestFree: result.earliestFree === undefined ? ownUntil : Math.min(result.earliestFree, ownUntil) }
}

/**
 * The account a NEW pooled pane starts on: the first usable member, else
 * the first existing one (the pane then waits like any exhausted pane);
 * `undefined` when the pool holds no existing profile at all.
 */
export function poolStartAccount(pool: AccountPool, lookup: MemberLookup, nowMs: number): { account: string | null } | undefined {
  const list = candidates(pool, lookup, nowMs, pool.members)
  const usable = pick(list)
  if (usable.account !== undefined) return { account: usable.account }
  return list.length > 0 ? { account: list[0].member } : undefined
}

/**
 * Builds the member lookup from the shared stores' data. A member counts
 * only while its profile exists AND belongs to the pool's agent; the default
 * profile (`null`) always exists.
 */
export function poolMemberLookup(
  provider: AccountPool['provider'],
  accounts: readonly { id: string; agentId: string; aliasesDefault?: boolean }[],
  statuses: Readonly<Record<string, { state: LoginState; identity?: string } | undefined>>,
  usage: Readonly<Record<string, AccountUsage | undefined>>,
  blocks: Readonly<Record<string, number | undefined>>
): MemberLookup {
  return member => {
    if (member !== null && !accounts.some(a => a.id === member && a.agentId === provider && !a.aliasesDefault)) return undefined
    const key = `${provider}:${member ?? ''}`
    const status = statuses[key]
    const sample = usage[key]
    return { status: status?.state, usage: sample?.identity === status?.identity ? sample : undefined, blockedUntil: blocks[blockKey(member)] }
  }
}
