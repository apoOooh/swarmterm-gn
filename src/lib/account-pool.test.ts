import { describe, expect, it } from 'vitest'
import { blockKey, liveBlocks, memberAvailability, nextPoolAccount, poolMemberLookup, poolStartAccount, type MemberInput } from './account-pool'
import type { AccountPool } from '@/tauri/accounts'

const NOW = 1_800_000_000_000
const sec = (ms: number) => Math.floor(ms / 1000)
const H = 3_600_000
const sample = (five?: number, seven?: number, fiveReset = NOW + 2 * H, sevenReset = NOW + 72 * H) => ({
  fiveHour: five === undefined ? undefined : { pct: five, resetsAt: sec(fiveReset) },
  sevenDay: seven === undefined ? undefined : { pct: seven, resetsAt: sec(sevenReset) },
  at: NOW - H
})
const ok = (five = 10, seven = 10): MemberInput => ({ status: 'connected', usage: sample(five, seven) })

describe('memberAvailability', () => {
  it('uses independent pool thresholds even for candidates about to reset', () => {
    const policy = { threshold: 85 }
    expect(memberAvailability(ok(84, 94), policy, NOW).state).toBe('available')
    expect(memberAvailability(ok(85, 94), policy, NOW).reasons).toEqual(['five-hour'])
    expect(memberAvailability(ok(84, 95), policy, NOW).reasons).toEqual(['seven-day'])
    expect(memberAvailability(ok(84, 92), { ...policy, weeklyThreshold: 92 }, NOW).reasons).toEqual(['seven-day'])
  })

  it('is available when logged in and both windows are below the threshold', () => {
    expect(memberAvailability(ok(89, 89), 90, NOW)).toEqual({ state: 'available', reasons: [] })
  })

  it('a full 5 h window blocks until its reset, a full week until the weekly reset even with 5 h free', () => {
    expect(memberAvailability(ok(90, 10), 90, NOW)).toEqual({ state: 'unavailable', until: sec(NOW + 2 * H) * 1000, reasons: ['five-hour'] })
    expect(memberAvailability(ok(10, 95), 90, NOW)).toEqual({ state: 'unavailable', until: sec(NOW + 72 * H) * 1000, reasons: ['seven-day'] })
  })

  it('both windows full: unavailable until the later reset', () => {
    const r = memberAvailability({ status: 'connected', usage: sample(99, 99, NOW + 4 * H, NOW + 3 * H) }, 90, NOW)
    expect(r.state).toBe('unavailable')
    expect(r.until).toBe(sec(NOW + 4 * H) * 1000)
    expect(r.reasons).toEqual(['five-hour', 'seven-day'])
  })

  it('an expired window counts as free, however full it was', () => {
    const usage = sample(100, 20, NOW - 1000)
    expect(memberAvailability({ status: 'connected', usage }, 90, NOW).state).toBe('available')
  })

  it('an old sample stays valid until its reset', () => {
    const usage = { ...sample(50, 50, NOW + H), at: NOW - 4 * H }
    expect(memberAvailability({ status: 'connected', usage }, 90, NOW).state).toBe('available')
  })

  it('missing usage, one missing window or an unchecked login is unknown', () => {
    expect(memberAvailability({ status: 'connected' }, 90, NOW).state).toBe('unknown')
    expect(memberAvailability({ status: 'connected', usage: sample(10, undefined) }, 90, NOW).state).toBe('unknown')
    expect(memberAvailability({ usage: sample(10, 10) }, 90, NOW).state).toBe('unknown')
  })

  it('a known full window wins over unknown parts', () => {
    expect(memberAvailability({ usage: sample(95, undefined) }, 90, NOW).state).toBe('unavailable')
  })

  it('an expired or missing login is unavailable with no time', () => {
    expect(memberAvailability({ status: 'expired', usage: sample(1, 1) }, 90, NOW)).toEqual({ state: 'unavailable', reasons: ['login'] })
    expect(memberAvailability({ status: 'loggedOut' }, 90, NOW)).toEqual({ state: 'unavailable', reasons: ['login'] })
  })

  it('a full window without a reset time is unavailable with no time', () => {
    const usage = { fiveHour: { pct: 95, resetsAt: null }, sevenDay: { pct: 1, resetsAt: sec(NOW + H) }, at: NOW }
    expect(memberAvailability({ status: 'connected', usage }, 90, NOW)).toEqual({ state: 'unavailable', reasons: ['five-hour'] })
  })

  it('a block in the future holds the account until then; a past one is ignored', () => {
    expect(memberAvailability({ ...ok(), blockedUntil: NOW + H }, 90, NOW)).toEqual({ state: 'unavailable', until: NOW + H, reasons: ['blocked'] })
    expect(memberAvailability({ ...ok(), blockedUntil: NOW - 1 }, 90, NOW).state).toBe('available')
    const both = memberAvailability({ status: 'connected', usage: sample(95, 10, NOW + 4 * H), blockedUntil: NOW + H }, 90, NOW)
    expect(both.until).toBe(sec(NOW + 4 * H) * 1000)
  })

  it('ignores values outside 0..100', () => {
    const usage = { fiveHour: { pct: 120, resetsAt: sec(NOW + H) }, sevenDay: { pct: 5, resetsAt: sec(NOW + H) }, at: NOW }
    expect(memberAvailability({ status: 'connected', usage }, 90, NOW).state).toBe('unknown')
  })
})

const pool = (members: (string | null)[], threshold = 90): AccountPool =>
  ({ id: 'p', name: 'P', provider: 'claude-code', members, threshold, whenExhausted: 'resume' })
const inputs = (map: Record<string, MemberInput | undefined>) => (member: string | null) => map[member ?? 'default']

describe('nextPoolAccount', () => {
  it('takes the next available member after the current one, in pool order, wrapping', () => {
    const lookup = inputs({ a: ok(), b: ok(), c: ok(), default: ok() })
    expect(nextPoolAccount(pool(['a', 'b', 'c']), 'b', lookup, NOW)).toEqual({ account: 'c', state: 'available' })
    expect(nextPoolAccount(pool(['a', 'b', 'c']), 'c', lookup, NOW)).toEqual({ account: 'a', state: 'available' })
    expect(nextPoolAccount(pool([null, 'a']), 'a', lookup, NOW)).toEqual({ account: null, state: 'available' })
  })

  it('never returns the current account', () => {
    expect(nextPoolAccount(pool(['a']), 'a', inputs({ a: ok() }), NOW).account).toBeUndefined()
  })

  it('ranks known-available members before unknown ones', () => {
    const lookup = inputs({ a: ok(), b: { status: 'connected' }, c: ok() })
    expect(nextPoolAccount(pool(['a', 'b', 'c']), 'a', lookup, NOW)).toEqual({ account: 'c', state: 'available' })
    const onlyUnknown = inputs({ a: ok(), b: { status: 'connected' }, c: ok(95, 1) })
    expect(nextPoolAccount(pool(['a', 'b', 'c']), 'a', onlyUnknown, NOW)).toEqual({ account: 'b', state: 'unknown' })
  })

  it('skips full and logged-out members; none left reports the earliest reset', () => {
    const lookup = inputs({
      a: ok(95, 1),
      b: { status: 'connected', usage: sample(10, 95, NOW + H, NOW + 30 * H) },
      c: { status: 'loggedOut' },
      d: { status: 'connected', usage: sample(99, 10, NOW + 3 * H) }
    })
    expect(nextPoolAccount(pool(['a', 'b', 'c', 'd']), 'a', lookup, NOW)).toEqual({ account: undefined, earliestFree: sec(NOW + 2 * H) * 1000 })
  })

  it('skips members whose profile no longer exists', () => {
    expect(nextPoolAccount(pool(['a', 'gone', 'b']), 'a', inputs({ a: ok(), b: ok() }), NOW).account).toBe('b')
  })

  it('a current account outside the pool starts from the top', () => {
    expect(nextPoolAccount(pool(['a', 'b']), 'x', inputs({ a: ok(), b: ok() }), NOW).account).toBe('a')
  })

  it('uses the pool threshold', () => {
    expect(nextPoolAccount(pool(['a', 'b'], 80), 'a', inputs({ a: ok(), b: ok(85, 1) }), NOW).account).toBeUndefined()
  })
})

describe('poolStartAccount', () => {
  it('starts a new pane on the first usable member', () => {
    expect(poolStartAccount(pool(['a', 'b']), inputs({ a: ok(95, 1), b: ok() }), NOW)).toEqual({ account: 'b' })
    expect(poolStartAccount(pool([null, 'b']), inputs({ default: ok(), b: ok() }), NOW)).toEqual({ account: null })
  })

  it('falls back to the first existing member when every one is used up', () => {
    expect(poolStartAccount(pool(['gone', 'a', 'b']), inputs({ a: ok(95, 1), b: ok(95, 1) }), NOW)).toEqual({ account: 'a' })
  })

  it('has nothing for a pool without existing members', () => {
    expect(poolStartAccount(pool(['gone']), inputs({}), NOW)).toBeUndefined()
    expect(poolStartAccount(pool([]), inputs({}), NOW)).toBeUndefined()
  })
})

describe('blockKey', () => {
  it('uses an empty key for the default profile', () => {
    expect(blockKey(null)).toBe('')
    expect(blockKey(undefined)).toBe('')
    expect(blockKey('a')).toBe('a')
  })
})

describe('poolMemberLookup', () => {
  const accounts = [{ id: 'a', agentId: 'claude-code' }, { id: 'x', agentId: 'codex' }]
  const usage = { 'claude-code:a': sample(10, 10), 'claude-code:': sample(20, 20) }
  const lookup = poolMemberLookup('claude-code', accounts, { 'claude-code:a': { state: 'connected' } }, usage, { '': NOW + H })

  it('checks a persisted usage binding against the current login before acting', () => {
    const bound = { 'claude-code:a': { ...sample(99, 99), identity: 'first' } }
    const get = (identity?: string) => poolMemberLookup('claude-code', accounts,
      { 'claude-code:a': { state: 'connected', identity } }, bound, {})('a')?.usage
    expect(get()).toBeUndefined()
    expect(get('new')).toBeUndefined()
    expect(get('first')).toBe(bound['claude-code:a'])
  })

  it('reads status, usage and block per account key, the default included', () => {
    expect(lookup('a')).toEqual({ status: 'connected', usage: usage['claude-code:a'], blockedUntil: undefined })
    expect(lookup(null)).toEqual({ status: undefined, usage: usage['claude-code:'], blockedUntil: NOW + H })
  })

  it('drops deleted profiles and profiles of another agent', () => {
    expect(lookup('gone')).toBeUndefined()
    expect(lookup('x')).toBeUndefined()
  })
})

describe('liveBlocks (SWA-119)', () => {
  it('lists members with a block still in force, in pool order', () => {
    const blocks = { '': 5_000, a: 1_000, b: 9_000, z: 9_000 }
    expect(liveBlocks(['b', null, 'a'], blocks, 2_000)).toEqual([{ member: 'b', until: 9_000 }, { member: null, until: 5_000 }])
    expect(liveBlocks(['a'], blocks, 2_000)).toEqual([])
    expect(liveBlocks([null], {}, 0)).toEqual([])
  })
})
