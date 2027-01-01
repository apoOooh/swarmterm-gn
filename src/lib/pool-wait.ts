/**
 * Account pool reset wait (SWA-115): what a pooled pane does once every
 * member is used up. Pure; `pool-wait-runtime.ts` feeds it the stores and
 * the wall clock.
 *
 * The wait ends at the earliest reset plus a grace period: Anthropic's
 * reported `resetsAt` is the boundary, and a request sent in the very first
 * seconds after it can still be refused. When nothing reports a time, the
 * pane re-checks on a fixed interval instead of guessing.
 */
import type { AccountPool } from '@/tauri/accounts'
import { memberAvailability, nextPoolAccount, weeklyThreshold, type MemberLookup } from './account-pool'
import { usageWindow } from './account-usage'
import { limitCycleKey } from './pool-switch'
import { SOURCE_RESET_GUARD_MS } from './pool-wrapup'
import type { MemberId, PoolRotation } from './pool-rotation'
import { poolWaitKey } from './pool-wait-storage'

/** After the reported reset, before the first attempt. */
export const RESET_GRACE_MS = 60_000
/** Re-check interval when no member reports a reset time. */
export const UNKNOWN_RECHECK_MS = 30 * 60_000

/**
 * Epoch ms the wait ends. `earliestFree` comes from `nextPoolAccount`; when
 * it is unknown, the earliest still-future reset among the full usage
 * windows (`fallbackResets`, epoch ms) stands in. `null` = no time known.
 */
export function resumeAtFor(earliestFree: number | undefined, now: number, fallbackResets: readonly (number | undefined)[] = []): number | null {
  if (earliestFree !== undefined) return earliestFree + RESET_GRACE_MS
  const future = fallbackResets.filter((t): t is number => t !== undefined && t > now)
  return future.length > 0 ? Math.min(...future) + RESET_GRACE_MS : null
}

/** Resets (epoch ms) of every member window that is full at the pool's
 *  threshold and still ahead: the fallback for `resumeAtFor`. */
export function poolUsageResets(pool: AccountPool, lookup: MemberLookup, now: number): number[] {
  const out: number[] = []
  for (const member of pool.members) {
    const usage = lookup(member)?.usage
    for (const [key, threshold] of [['fiveHour', pool.threshold], ['sevenDay', weeklyThreshold(pool)]] as const) {
      const w = usageWindow(usage, key, now)
      if (!w?.resetsAt || w.pct < threshold) continue
      const ms = w.resetsAt * 1000
      if (ms > now) out.push(ms)
    }
  }
  return out
}

/** Wall clock against the stored end: survives sleep, unlike a long timer. */
export function isDue(entry: { resumeAt?: number }, now: number): boolean {
  return entry.resumeAt !== undefined && entry.resumeAt <= now
}

export type DueDecision =
  | { kind: 'switch'; target: MemberId }
  | { kind: 'continue-same' }
  | { kind: 'reschedule'; resumeAt: number; known: boolean }
  | { kind: 'skip-working' }

export interface DueInput {
  pool: AccountPool
  /** Account the pane runs on now (`null` = default profile). */
  current: MemberId
  lookup: MemberLookup
  now: number
  /** Explicit skips stay hidden. A previously left account may have reset. */
  rotation?: Pick<PoolRotation, 'skipped' | 'leftAccounts' | 'cycleKey' | 'resumeAt' | 'trigger'>
  /** Last time the pane's agent started working (epoch ms). */
  workingSince?: number
  /** A prior phase or a previous app run already observed a replacement turn. */
  continued?: boolean
  waitingSince: number
}

/**
 * What to do when the wait is due. A pane that went to work during the wait
 * has already continued on its own (Claude Code's
 * `autoContinueAtUsageLimit`, or the user typed): a second continue prompt
 * would start a duplicate turn. Otherwise a known-free member wins over an
 * `unknown` one, and the pane's own account over another at the same
 * certainty (no handoff, no session copy needed).
 */
export function decideOnDue(input: DueInput): DueDecision {
  const { pool, current, lookup, now, rotation } = input
  if (input.continued || (input.workingSince !== undefined && input.workingSince > input.waitingSince)) return { kind: 'skip-working' }
  const visible: MemberLookup = (m) => (m !== current && rotation?.skipped.includes(m) ? undefined : lookup(m))
  const next = nextPoolAccount(pool, current, visible, now)
  const own = lookup(current)
  const self = own && pool.members.includes(current) ? memberAvailability(own, pool, now) : undefined
  const ownState = self?.state
  // A free target must not shorten a wait for this pane's own imminent
  // recovery. The cycle and grace deadline survive a restart together.
  const limited = rotation?.trigger === 'hard-limit' || rotation?.trigger === 'blocked'
  if (limited && self?.until && self.until <= now + SOURCE_RESET_GUARD_MS) {
    return { kind: 'reschedule', resumeAt: self.until + RESET_GRACE_MS, known: true }
  }
  const ownReset = limited && rotation.resumeAt && rotation.cycleKey === limitCycleKey(current, rotation.resumeAt - RESET_GRACE_MS)
  if (ownState === 'available' || (ownReset && ownState === 'unknown')) return { kind: 'continue-same' }
  if (next.account !== undefined && next.state === 'available') return { kind: 'switch', target: next.account }
  if (ownState === 'unknown') return { kind: 'continue-same' }
  if (next.account !== undefined) return { kind: 'switch', target: next.account }
  const at = resumeAtFor(next.earliestFree, now, poolUsageResets(pool, visible, now))
  // A reset time already behind us means the samples are stale, not that
  // the account is free: wait the plain interval rather than spin.
  return at !== null && at > now ? { kind: 'reschedule', resumeAt: at, known: true } : { kind: 'reschedule', resumeAt: now + UNKNOWN_RECHECK_MS, known: false }
}

/**
 * End of a wait that starts now: the earliest time any member (the pane's
 * own account included) is free, plus grace; without a time, the fixed
 * re-check interval (`known: false` = notify without a time).
 */
export function waitEnd(
  pool: AccountPool,
  current: MemberId,
  lookup: MemberLookup,
  now: number,
  rotation?: Pick<PoolRotation, 'skipped' | 'leftAccounts'>
): { resumeAt: number; known: boolean } {
  // A member we just left is hidden until its reset. Its reset is precisely
  // what can end this wait, so only an explicit user Skip hides its time.
  const visible: MemberLookup = (m) => (m !== current && rotation?.skipped.includes(m) ? undefined : lookup(m))
  const at = resumeAtFor(nextPoolAccount(pool, current, visible, now).earliestFree, now, poolUsageResets(pool, visible, now))
  return at !== null ? { resumeAt: at, known: true } : { resumeAt: now + UNKNOWN_RECHECK_MS, known: false }
}

export interface WaitLeaf {
  terminalId: string
  paneOwner?: string
  workspaceId?: string
  accountId?: string
  agentId?: string
  poolId?: string
  sessionId?: string
  resumeSessionId?: string
}

export interface AdoptPlan<E> {
  adopt: { terminalId: string; entry: E }[]
  /** Storage keys whose entries are dropped, scoped to a single pane. */
  drop: string[]
}

/** How long after start a persisted wait may wait for its pane to reappear. */
export const ADOPT_WINDOW_MS = 2 * 60_000

/**
 * Restart: matches persisted waits to restored pooled Claude panes by
 * session id. `done` holds sessions already handled in this process. An
 * entry whose pane is still missing after `ADOPT_WINDOW_MS` belongs to a
 * workspace that was not restored (or closed) and is dropped; a pane now in
 * another pool keeps nothing.
 */
export function adoptWaits<E extends { sessionId: string; poolId: string; fromAccount?: MemberId; workspaceId?: string; paneOwner?: string }>(
  entries: readonly E[],
  leaves: readonly WaitLeaf[],
  now: number,
  startedAt: number,
  done: ReadonlySet<string> = new Set()
): AdoptPlan<E> {
  const plan: AdoptPlan<E> = { adopt: [], drop: [] }
  for (const entry of entries) {
    const key = poolWaitKey(entry)
    if (done.has(key)) continue
    // A scoped record and an unbound legacy record for the same session
    // cannot safely be assigned to one pane in either arrival order.
    if (key === entry.sessionId && entries.some(e => e.sessionId === entry.sessionId && poolWaitKey(e) !== key)) {
      plan.drop.push(key)
      continue
    }
    const matching = leaves.filter((l) => (l.sessionId ?? l.resumeSessionId) === entry.sessionId &&
      (!entry.workspaceId || entry.workspaceId === l.workspaceId) && (!entry.paneOwner || entry.paneOwner === l.paneOwner))
    const leaf = matching[0]
    if (leaf === undefined) {
      if (now - startedAt >= ADOPT_WINDOW_MS) plan.drop.push(key)
      continue
    }
    if (matching.length !== 1 || leaf.agentId !== 'claude-code' || leaf.poolId !== entry.poolId ||
      (entry.fromAccount !== undefined && (leaf.accountId ?? null) !== entry.fromAccount)) plan.drop.push(key)
    else plan.adopt.push({ terminalId: leaf.terminalId, entry })
  }
  return plan
}

/** A pane reattached from the terminal host keeps its running agent, so no
 *  new `agent:session` comes; after this long idle stands in for it. */
export const ADOPT_SETTLE_MS = 2 * 60_000

/**
 * Whether a due wait may be acted on now. An adopted pane (restart) waits
 * for its resumed session to report in and settle idle, so a missed reset
 * is checked against the live pane, not a half-started one.
 */
export function dueGate(g: { adopted: boolean; sessionSeen: boolean; sameProcess?: boolean; agentState?: string; adoptedForMs?: number }): boolean {
  if (!g.adopted) return true
  const settled = g.sessionSeen || (g.sameProcess === true && (g.adoptedForMs ?? 0) >= ADOPT_SETTLE_MS)
  return settled && g.agentState === 'idle'
}
