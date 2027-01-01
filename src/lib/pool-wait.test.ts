import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountPool } from '@/tauri/accounts'
import type { MemberInput, MemberLookup } from './account-pool'
import { poolWaitKey } from './pool-wait-storage'
import {
  ADOPT_SETTLE_MS,
  ADOPT_WINDOW_MS,
  RESET_GRACE_MS,
  UNKNOWN_RECHECK_MS,
  adoptWaits,
  decideOnDue,
  dueGate,
  isDue,
  poolUsageResets,
  resumeAtFor,
  waitEnd
} from './pool-wait'

const NOW = 1_800_000_000_000
const sec = (ms: number) => ms / 1000

const pool = (members: (string | null)[], whenExhausted: 'resume' | 'notify' = 'resume'): AccountPool => ({
  id: 'p1', name: 'Pool', provider: 'claude-code', members, threshold: 90, whenExhausted
})

const free: MemberInput = { status: 'connected', usage: { fiveHour: { pct: 10 }, sevenDay: { pct: 10 }, at: NOW } }
const full = (resetMs?: number): MemberInput => ({
  status: 'connected',
  usage: { fiveHour: { pct: 100, resetsAt: resetMs === undefined ? null : sec(resetMs) }, sevenDay: { pct: 10 }, at: NOW }
})
const unknown: MemberInput = {}
const lookupOf = (m: Record<string, MemberInput>): MemberLookup => (id) => m[id ?? '']

describe('resumeAtFor', () => {
  it('adds the grace to the earliest free time', () => {
    expect(resumeAtFor(NOW + 1000, NOW)).toBe(NOW + 1000 + RESET_GRACE_MS)
  })
  it('falls back to the earliest future usage reset', () => {
    expect(resumeAtFor(undefined, NOW, [NOW - 5, NOW + 9000, NOW + 3000, undefined])).toBe(NOW + 3000 + RESET_GRACE_MS)
  })
  it('is null without any time', () => {
    expect(resumeAtFor(undefined, NOW)).toBeNull()
    expect(resumeAtFor(undefined, NOW, [NOW - 1])).toBeNull()
  })
})

describe('poolUsageResets', () => {
  it('uses the independent weekly setting when collecting reset times', () => {
    const weekly = lookupOf({ a: { usage: { at: NOW, sevenDay: { pct: 94, resetsAt: sec(NOW + 3600_000) } } } })
    expect(poolUsageResets(pool(['a']), weekly, NOW)).toEqual([])
    expect(poolUsageResets({ ...pool(['a']), weeklyThreshold: 94 }, weekly, NOW)).toEqual([NOW + 3600_000])
  })
  it('lists only full, future windows of members', () => {
    const p = pool(['a', 'b', 'c'])
    const l = lookupOf({ a: full(NOW + 100_000), b: free, c: full(NOW - 1000) })
    expect(poolUsageResets(p, l, NOW)).toEqual([Math.floor(NOW + 100_000)])
  })
})

describe('isDue', () => {
  it('compares the wall clock with resumeAt', () => {
    expect(isDue({ resumeAt: NOW }, NOW)).toBe(true)
    expect(isDue({ resumeAt: NOW + 1 }, NOW)).toBe(false)
    expect(isDue({}, NOW)).toBe(false)
  })
})

describe('decideOnDue', () => {
  const base = { now: NOW, waitingSince: NOW - 60_000 }

  it('skips when the pane went to work during the wait', () => {
    const d = decideOnDue({ ...base, pool: pool(['a', 'b']), current: 'a', lookup: lookupOf({ a: free, b: free }), workingSince: NOW - 1000 })
    expect(d).toEqual({ kind: 'skip-working' })
  })

  it('does not skip for work from before the wait', () => {
    const d = decideOnDue({ ...base, pool: pool(['a', 'b']), current: 'a', lookup: lookupOf({ a: free, b: full(NOW + 1e6) }), workingSince: NOW - 120_000 })
    expect(d).toEqual({ kind: 'continue-same' })
  })

  it('switches to a free different member', () => {
    const d = decideOnDue({ ...base, pool: pool(['a', 'b']), current: 'a', lookup: lookupOf({ a: full(NOW + 1e6), b: free }) })
    expect(d).toEqual({ kind: 'switch', target: 'b' })
  })

  it('continues on its own account when that one is free again', () => {
    const d = decideOnDue({ ...base, pool: pool(['a', 'b']), current: 'a', lookup: lookupOf({ a: free, b: full(NOW + 1e6) }) })
    expect(d).toEqual({ kind: 'continue-same' })
  })

  it('prefers its own known-free account over an unknown member', () => {
    const d = decideOnDue({ ...base, pool: pool(['a', 'b']), current: 'a', lookup: lookupOf({ a: free, b: unknown }) })
    expect(d).toEqual({ kind: 'continue-same' })
  })

  it('a known-free member wins over its own unknown account', () => {
    const d = decideOnDue({ ...base, pool: pool(['a', 'b']), current: 'a', lookup: lookupOf({ a: unknown, b: free }) })
    expect(d).toEqual({ kind: 'switch', target: 'b' })
  })

  it('stays on its own unknown account rather than an unknown member', () => {
    const d = decideOnDue({ ...base, pool: pool(['a', 'b']), current: 'a', lookup: lookupOf({ a: unknown, b: unknown }) })
    expect(d).toEqual({ kind: 'continue-same' })
  })

  it('takes an unknown member when its own account is still full', () => {
    const d = decideOnDue({ ...base, pool: pool(['a', 'b']), current: 'a', lookup: lookupOf({ a: full(NOW + 1e6), b: unknown }) })
    expect(d).toEqual({ kind: 'switch', target: 'b' })
  })

  it('hides skipped and left members', () => {
    const d = decideOnDue({
      ...base, pool: pool(['a', 'b', 'c']), current: 'a',
      lookup: lookupOf({ a: full(NOW + 1e6), b: free, c: free }),
      rotation: { skipped: ['b'], leftAccounts: [] }
    })
    expect(d).toEqual({ kind: 'switch', target: 'c' })
  })

  it('reschedules to the next reset plus grace', () => {
    const d = decideOnDue({ ...base, pool: pool(['a', 'b']), current: 'a', lookup: lookupOf({ a: full(NOW + 500_000), b: full(NOW + 200_000) }) })
    expect(d).toEqual({ kind: 'reschedule', resumeAt: NOW + 200_000 + RESET_GRACE_MS, known: true })
  })

  it('re-checks after the fixed interval when no time is known', () => {
    const d = decideOnDue({ ...base, pool: pool(['a', 'b']), current: 'a', lookup: lookupOf({ a: full(), b: full() }) })
    expect(d).toEqual({ kind: 'reschedule', resumeAt: NOW + UNKNOWN_RECHECK_MS, known: false })
  })

  it('handles the default profile as current', () => {
    const d = decideOnDue({ ...base, pool: pool([null, 'b']), current: null, lookup: lookupOf({ '': free, b: full(NOW + 1e6) }) })
    expect(d).toEqual({ kind: 'continue-same' })
  })
})

describe('waitEnd', () => {
  it('wakes for the previously left member if it resets first, ignoring skipped members', () => {
    const lookup = lookupOf({ a: full(NOW + 900_000), b: full(NOW + 100_000), c: full(NOW + 40_000) })
    expect(waitEnd(pool(['a', 'b', 'c']), 'a', lookup, NOW, { skipped: ['c'], leftAccounts: ['b'] }))
      .toEqual({ resumeAt: NOW + 100_000 + RESET_GRACE_MS, known: true })
  })
  it('ends at the earliest reset of any member, own included', () => {
    expect(waitEnd(pool(['a', 'b']), 'a', lookupOf({ a: full(NOW + 100_000), b: full(NOW + 900_000) }), NOW)).toEqual({ resumeAt: NOW + 100_000 + RESET_GRACE_MS, known: true })
  })
  it('re-checks on the interval without any time', () => {
    expect(waitEnd(pool(['a', 'b']), 'a', lookupOf({ a: full(), b: full() }), NOW)).toEqual({ resumeAt: NOW + UNKNOWN_RECHECK_MS, known: false })
  })
})

describe('adoptWaits (restart)', () => {
  const entry = (sessionId: string, poolId = 'p1') => ({ sessionId, poolId })
  const leaf = (terminalId: string, sessionId: string, extra: object = {}) => ({ terminalId, agentId: 'claude-code', poolId: 'p1', sessionId, ...extra })

  it('adopts a restored pooled Claude pane by session id', () => {
    const plan = adoptWaits([entry('s1')], [leaf('t1', 's1')], NOW, NOW)
    expect(plan).toEqual({ adopt: [{ terminalId: 't1', entry: entry('s1') }], drop: [] })
  })

  it('also matches the resume session id', () => {
    const plan = adoptWaits([entry('s1')], [{ terminalId: 't1', agentId: 'claude-code', poolId: 'p1', resumeSessionId: 's1' }], NOW, NOW)
    expect(plan.adopt).toHaveLength(1)
  })

  it('never adopts a stale resume id over the actual session or a different account', () => {
    const wait = { ...entry('s1'), fromAccount: 'a' }
    const other = leaf('t1', 's2', { resumeSessionId: 's1', accountId: 'a' })
    expect(adoptWaits([wait], [other], NOW, NOW).adopt).toEqual([])
    expect(adoptWaits([wait], [leaf('t1', 's1', { accountId: 'b' })], NOW, NOW).adopt).toEqual([])
  })

  it('adopts only the original saved pane, leaving older ambiguous entries unused', () => {
    const wait = { ...entry('s1'), workspaceId: 'w', paneOwner: 'owner' }
    const restored = leaf('live', 's1', { workspaceId: 'w', paneOwner: 'owner' })
    const copy = leaf('copy', 's1', { workspaceId: 'other', paneOwner: 'duplicate' })
    expect(adoptWaits([wait], [copy], NOW, NOW)).toEqual({ adopt: [], drop: [] })
    expect(adoptWaits([wait], [copy, restored], NOW, NOW).adopt).toEqual([{ terminalId: 'live', entry: wait }])
    expect(adoptWaits([entry('s1')], [copy, restored], NOW, NOW).drop).toEqual(['s1'])
  })

  it('drops only a missing copy and ignores a competing unscoped legacy wait', () => {
    const a = { ...entry('s1'), workspaceId: 'w', paneOwner: 'owner' }
    const b = { ...a, paneOwner: 'other' }
    const restored = leaf('live', 's1', { workspaceId: 'w', paneOwner: 'owner' })
    const plan = adoptWaits([b, a, entry('s1')], [restored], NOW + ADOPT_WINDOW_MS, NOW)
    expect(plan).toEqual({ adopt: [{ terminalId: 'live', entry: a }], drop: [poolWaitKey(b), 's1'] })
  })

  it('keeps a missing pane during the adopt window, drops it after', () => {
    expect(adoptWaits([entry('s1')], [], NOW + ADOPT_WINDOW_MS - 1, NOW)).toEqual({ adopt: [], drop: [] })
    expect(adoptWaits([entry('s1')], [], NOW + ADOPT_WINDOW_MS, NOW)).toEqual({ adopt: [], drop: ['s1'] })
  })

  it('drops an entry whose pane left the pool or runs another agent', () => {
    expect(adoptWaits([entry('s1')], [leaf('t1', 's1', { poolId: 'p2' })], NOW, NOW).drop).toEqual(['s1'])
    expect(adoptWaits([entry('s1')], [leaf('t1', 's1', { agentId: 'codex' })], NOW, NOW).drop).toEqual(['s1'])
  })

  it('skips sessions already handled', () => {
    expect(adoptWaits([entry('s1')], [leaf('t1', 's1')], NOW, NOW, new Set(['s1']))).toEqual({ adopt: [], drop: [] })
  })
})

describe('dueGate (missed reset)', () => {
  it('acts at once for a live wait', () => {
    expect(dueGate({ adopted: false, sessionSeen: false })).toBe(true)
  })
  it('waits for the resumed session and idle after a restart', () => {
    expect(dueGate({ adopted: true, sessionSeen: false, agentState: 'idle' })).toBe(false)
    expect(dueGate({ adopted: true, sessionSeen: true, agentState: 'unknown' })).toBe(false)
    expect(dueGate({ adopted: true, sessionSeen: true, agentState: 'idle' })).toBe(true)
  })
  it('lets a reattached pane (no new session event) through after the settle time', () => {
    expect(dueGate({ adopted: true, sessionSeen: false, agentState: 'idle', adoptedForMs: ADOPT_SETTLE_MS - 1 })).toBe(false)
    expect(dueGate({ adopted: true, sessionSeen: false, agentState: 'idle', adoptedForMs: ADOPT_SETTLE_MS })).toBe(false)
    expect(dueGate({ adopted: true, sessionSeen: false, sameProcess: true, agentState: 'idle', adoptedForMs: ADOPT_SETTLE_MS })).toBe(true)
  })
})

describe('missed reset after sleep (fake timers)', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW) })
  afterEach(() => { vi.useRealTimers() })

  it('a wait stored before sleep is due by wall clock, then resumes', () => {
    const stored = { resumeAt: Date.now() + 10 * 60_000 }
    expect(isDue(stored, Date.now())).toBe(false)
    // Sleep: no timer fires, the wall clock jumps.
    vi.setSystemTime(NOW + 3 * 60 * 60_000)
    expect(isDue(stored, Date.now())).toBe(true)
    const d = decideOnDue({ pool: pool(['a', 'b']), current: 'a', lookup: lookupOf({ a: full(NOW + 10 * 60_000), b: full(NOW + 10 * 60_000) }), now: Date.now(), waitingSince: NOW })
    // Both resets passed during sleep: the expired windows count as free,
    // and the pane's own account wins (no session copy needed).
    expect(d).toEqual({ kind: 'continue-same' })
  })
})
