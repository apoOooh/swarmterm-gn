import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initialRotation, type PoolRotation } from './pool-rotation'
import { timeZoneCode } from '@/tauri/agent-state'
import {
  isLimitedSwitch,
  MAX_BLOCK_MS,
  NOTICE_FALLBACK_MS,
  SESSION_WAIT_MS,
  afterSkippedTarget,
  afterTargetUnavailable,
  decideHardLimit,
  decideRotation,
  decideSwitchNow,
  limitCycleKey,
  pruneLeftAccounts,
  resolveLimitReset,
  sessionResumed,
  suppressionLifts,
  type RotationSnapshot
} from './pool-switch'

const local = (y: number, mo: number, d: number, h = 0, mi = 0): number => new Date(y, mo - 1, d, h, mi).getTime()

describe('resolveLimitReset', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('takes the next local occurrence of a clock time, across midnight', () => {
    const now = local(2026, 12, 11, 14, 0)
    expect(resolveLimitReset({ hour: 15, minute: 10 }, 'five-hour', undefined, now)).toBe(local(2026, 12, 11, 15, 10))
    const late = local(2026, 12, 11, 23, 30)
    expect(resolveLimitReset({ hour: 2, minute: 0 }, 'five-hour', undefined, late)).toBe(local(2026, 12, 12, 2, 0))
    // Across a month end too.
    expect(resolveLimitReset({ hour: 1, minute: 0 }, 'five-hour', undefined, local(2026, 11, 30, 22))).toBe(local(2026, 12, 1, 1, 0))
  })

  it('takes a dated hint in this year, or next year once it passed', () => {
    const now = local(2026, 12, 3, 10)
    expect(resolveLimitReset({ month: 12, day: 9, hour: 12, minute: 0 }, 'weekly', undefined, now)).toBe(local(2026, 12, 9, 12))
    const nye = local(2026, 12, 30, 10)
    expect(resolveLimitReset({ month: 1, day: 2, hour: 9, minute: 0 }, 'weekly', undefined, nye)).toBe(local(2027, 1, 2, 9))
  })

  it('does not roll the current reset minute forward a day or year', () => {
    const now = local(2026, 12, 11, 15, 10) + 20_000
    const known = now + 25_000
    expect(resolveLimitReset({ hour: 15, minute: 10 }, 'five-hour', known / 1000, now)).toBe(known)
    expect(resolveLimitReset({ month: 12, day: 11, hour: 15, minute: 10 }, 'weekly', known / 1000, now)).toBe(known)
  })

  it('rejects normalized calendar mistakes and mismatched printed time zones', () => {
    const now = local(2026, 2, 28, 12)
    const known = now + 90_000
    const here = timeZoneCode(Intl.DateTimeFormat().resolvedOptions().timeZone)
    expect(resolveLimitReset({ hour: 13, minute: 0, timeZoneCode: here }, 'weekly', null, now)).toBe(local(2026, 2, 28, 13))
    expect(resolveLimitReset({ hour: 13, minute: 0 }, 'weekly', known / 1000, now)).toBe(known)
    for (const reset of [
      { month: 2, day: 30, hour: 13, minute: 0 },
      { month: 2, hour: 13, minute: 0 },
      { hour: 24, minute: 0 },
      { hour: 13, minute: 0, timeZoneCode: (here + 1) >>> 0 }
    ]) expect(resolveLimitReset(reset, 'weekly', null, now)).toBe(now + 7 * 86_400_000)
  })

  it('falls back to the usage reset, then a whole window, capped at 8 days', () => {
    const now = local(2026, 12, 11, 10)
    expect(resolveLimitReset(undefined, 'five-hour', now / 1000 + 600, now)).toBe(now + 600_000)
    // A past usage reset is no answer.
    expect(resolveLimitReset(undefined, 'five-hour', now / 1000 - 600, now)).toBe(now + 5 * 3_600_000)
    expect(resolveLimitReset(undefined, 'weekly', null, now)).toBe(now + 7 * 86_400_000)
    // An implausible date or a clock outside the window falls back to reliable usage.
    expect(resolveLimitReset({ month: 12, day: 10, hour: 9, minute: 0 }, 'weekly', now / 1000 + 300, now)).toBe(now + 300_000)
    expect(resolveLimitReset({ hour: 9, minute: 59 }, 'five-hour', now / 1000 + 300, now)).toBe(now + 300_000)
    expect(resolveLimitReset(undefined, 'weekly', now / 1000 + 10 * 86_400, now)).toBe(now + MAX_BLOCK_MS)
  })
})

const NOW = 1_000_000_000

function snap(r: Partial<PoolRotation>, over: Partial<RotationSnapshot> = {}): RotationSnapshot {
  return {
    r: { ...initialRotation('p', 'a', NOW - 10 * 60_000), ...r },
    now: NOW,
    agentState: 'idle',
    agentSinceMs: NOW - 5000,
    pendingPool: false,
    pendingUser: false,
    current: 'a',
    next: { account: 'b', state: 'available' },
    whenExhausted: 'resume',
    ...over
  }
}

describe('decideRotation', () => {
  it('waits in preparing until the turn after the notice ended', () => {
    const preparing: Partial<PoolRotation> = { phase: 'preparing', noticeAt: NOW - 3000, cycleKey: 'a|5h|1', handoffDir: 'D:/h' }
    // Idle since before the notice: that turn has not run yet.
    expect(decideRotation(snap(preparing, { agentSinceMs: NOW - 4000 }))).toEqual({ kind: 'none' })
    expect(decideRotation(snap(preparing, { agentState: 'working', agentSinceMs: NOW - 2000 }))).toEqual({ kind: 'none' })
    // Idle after the notice but not settled yet.
    expect(decideRotation(snap(preparing, { agentSinceMs: NOW - 500 }))).toEqual({ kind: 'none' })
    expect(decideRotation(snap(preparing, { agentSinceMs: NOW - 2000 }))).toEqual({
      kind: 'queue',
      target: 'b',
      patch: { trigger: 'threshold', handoffs: 'written', cycleKey: 'a|5h|1', lastRotationCycle: 'a|5h|1', target: 'b' }
    })
  })

  it('goes on without handoffs when no notice went out within 3 minutes of idling', () => {
    const fresh = { phase: 'preparing' as const, phaseAt: NOW - 60_000, cycleKey: 'k' }
    expect(decideRotation(snap(fresh))).toEqual({ kind: 'none' })
    const stale = { ...fresh, phaseAt: NOW - NOTICE_FALLBACK_MS - 1 }
    expect(decideRotation(snap(stale))).toMatchObject({ kind: 'queue', patch: { handoffs: 'none' } })
    expect(decideRotation(snap(stale, { agentState: 'working' }))).toEqual({ kind: 'none' })
  })

  it('waits for a reset when no member is free', () => {
    const r = { phase: 'preparing' as const, noticeAt: NOW - 9000, cycleKey: 'k' }
    expect(decideRotation(snap(r, { next: { account: undefined, earliestFree: NOW + 1 }, whenExhausted: 'notify' }))).toEqual({
      kind: 'wait-reset',
      patch: { trigger: 'threshold', handoffs: 'none', cycleKey: 'k', lastRotationCycle: 'k', target: undefined, waitingSince: NOW, waitMode: 'notify' }
    })
  })

  it('ends a preparation if the notice never starts a turn, without starting another', () => {
    expect(decideRotation(snap({ phase: 'preparing', noticeAt: NOW - NOTICE_FALLBACK_MS - 1 },
      { agentSinceMs: NOW - NOTICE_FALLBACK_MS - 1000 }))).toEqual({ kind: 'notice-timeout' })
  })

  it('rotates once per cycle and never while paused or after a user pick', () => {
    const r = { phase: 'preparing' as const, noticeAt: NOW - 9000, cycleKey: 'k' }
    expect(decideRotation(snap({ ...r, lastRotationCycle: 'k' }))).toEqual({ kind: 'reset' })
    expect(decideRotation(snap({ ...r, paused: true }))).toEqual({ kind: 'none' })
    expect(decideRotation(snap(r, { pendingUser: true }))).toEqual({ kind: 'none' })
  })

  it('moves a pane off a blocked account without a notice and without a prompt', () => {
    const until = NOW + 3_600_000
    const action = decideRotation(snap({}, { currentBlockedUntil: until }))
    expect(action).toMatchObject({ kind: 'queue', target: 'b', patch: { trigger: 'blocked', handoffs: 'not-needed' } })
    // Same block again (wait cancelled, back to idle): no second rotation.
    const key = limitCycleKey('a', until)
    expect(decideRotation(snap({ lastRotationCycle: key }, { currentBlockedUntil: until }))).toEqual({ kind: 'none' })
    // The pane that hit the limit itself recorded the same cycle: its
    // cancelled wait must not come back as a "blocked" cycle.
    const hard = decideHardLimit(snap({}, { next: { account: undefined } }), until)
    expect(hard.kind === 'wait-reset' && hard.patch.lastRotationCycle).toBe(key)
    // An expired block is no trigger.
    expect(decideRotation(snap({}, { currentBlockedUntil: NOW - 1 }))).toEqual({ kind: 'none' })
    // A notice already out keeps its handoffs.
    expect(decideRotation(snap({ phase: 'preparing', noticeAt: NOW - 1, handoffDir: 'D:/h' }, { currentBlockedUntil: until, agentState: 'working' }))).toMatchObject({
      patch: { trigger: 'blocked', handoffs: 'written' }
    })
  })

  it('requeues a waiting-idle target that has no queued switch (after SWA-115 reset)', () => {
    expect(decideRotation(snap({ phase: 'waiting-idle', target: 'c' }))).toEqual({ kind: 'requeue', target: 'c' })
    expect(decideRotation(snap({ phase: 'waiting-idle', target: 'c' }, { pendingPool: true }))).toEqual({ kind: 'none' })
    expect(decideRotation(snap({ phase: 'waiting-idle', target: 'c' }, { pendingUser: true }))).toEqual({ kind: 'none' })
  })

  it('re-picks a waiting-idle pane left without a target instead of sitting there', () => {
    expect(decideRotation(snap({ phase: 'waiting-idle' }))).toEqual({ kind: 'queue', target: 'b', patch: { target: 'b' } })
    expect(decideRotation(snap({ phase: 'waiting-idle' }, { next: { account: undefined } }))).toMatchObject({
      kind: 'wait-reset',
      patch: { target: undefined, waitingSince: NOW }
    })
    // A queued pool switch (to a member not skipped) still runs.
    expect(decideRotation(snap({ phase: 'waiting-idle' }, { pendingPool: true, pendingPoolTo: 'c' }))).toEqual({ kind: 'none' })
  })

  it('re-enters the reset wait afresh: no old resumeAt from the earlier wait', () => {
    // waiting-reset -> waiting-idle (SWA-115) kept its resumeAt; the wait it
    // falls back into must compute a new one, not fire at once.
    const action = decideRotation(snap({ phase: 'waiting-idle', resumeAt: NOW - 60_000, waitingSince: NOW - 3_600_000 }, { next: { account: undefined } }))
    expect(action.kind).toBe('wait-reset')
    if (action.kind !== 'wait-reset') return
    expect('resumeAt' in action.patch && action.patch.resumeAt === undefined).toBe(true)
    expect(action.patch.waitingSince).toBe(NOW)
  })

  it('drops a queued pool switch to a member skipped since and picks the next one', () => {
    const skipped = { phase: 'waiting-idle' as const, skipped: ['c'] }
    expect(decideRotation(snap(skipped, { pendingPool: true, pendingPoolTo: 'c', next: { account: 'd' } }))).toEqual({
      kind: 'queue',
      target: 'd',
      patch: { target: 'd' },
      dropPending: true
    })
    expect(decideRotation(snap(skipped, { pendingPool: true, pendingPoolTo: 'c', next: { account: undefined } }))).toMatchObject({
      kind: 'wait-reset',
      dropPending: true
    })
    // The user's own pick still wins.
    expect(decideRotation(snap(skipped, { pendingUser: true, next: { account: 'd' } }))).toEqual({ kind: 'none' })
  })

  it('delivers in switching once the resumed session is up, else times out', () => {
    const switching = { phase: 'switching' as const, switchedAt: NOW - 1000, fromGeneration: 3 }
    expect(decideRotation(snap(switching))).toEqual({ kind: 'none' })
    expect(decideRotation(snap({ ...switching, resumedAt: NOW - 10 }, { agentState: 'unknown' }))).toEqual({ kind: 'none' })
    expect(decideRotation(snap({ ...switching, resumedAt: NOW - 10, paused: true }))).toEqual({ kind: 'deliver' })
    expect(decideRotation(snap({ ...switching, switchedAt: NOW - SESSION_WAIT_MS - 1 }))).toEqual({ kind: 'timeout', resumed: false })
    expect(decideRotation(snap({ ...switching, resumedAt: NOW - SESSION_WAIT_MS - 1 }, { agentState: 'working' }))).toEqual({ kind: 'timeout', resumed: true })
  })

  it('leaves waiting-reset to SWA-115', () => {
    expect(decideRotation(snap({ phase: 'waiting-reset' }, { currentBlockedUntil: NOW + 5 }))).toEqual({ kind: 'none' })
  })
})

describe('decideHardLimit', () => {
  const until = NOW + 3_600_000
  it('starts a hard-limit cycle from idle or preparing', () => {
    expect(decideHardLimit(snap({}), until)).toEqual({
      kind: 'queue',
      target: 'b',
      patch: { trigger: 'hard-limit', handoffs: 'none', cycleKey: limitCycleKey('a', until), lastRotationCycle: limitCycleKey('a', until), target: 'b' }
    })
    expect(decideHardLimit(snap({ phase: 'preparing', noticeAt: NOW - 5, handoffDir: 'D:/h' }), until)).toMatchObject({
      patch: { trigger: 'hard-limit', handoffs: 'written' }
    })
  })

  it('waits when nothing is free, and does nothing for a cycle already moving or rotated', () => {
    expect(decideHardLimit(snap({}, { next: { account: undefined } }), until)).toMatchObject({ kind: 'wait-reset', patch: { trigger: 'hard-limit', waitingSince: NOW } })
    expect(decideHardLimit(snap({ phase: 'waiting-idle', target: 'b' }), until)).toEqual({ kind: 'none' })
    expect(decideHardLimit(snap({ phase: 'switching' }), until)).toEqual({ kind: 'none' })
    expect(decideHardLimit(snap({ lastRotationCycle: limitCycleKey('a', until) }), until)).toEqual({ kind: 'none' })
    expect(decideHardLimit(snap({ paused: true }), until)).toEqual({ kind: 'none' })
  })
})

describe('suppression after a failed switch', () => {
  it('blocks automatic triggers on the suppressed account only', () => {
    expect(decideRotation(snap({ suppressedFor: 'a' }, { currentBlockedUntil: NOW + 5 }))).toEqual({ kind: 'none' })
    expect(decideRotation(snap({ phase: 'preparing', noticeAt: NOW - 9000, suppressedFor: 'a' }))).toEqual({ kind: 'reset' })
    expect(decideHardLimit(snap({ suppressedFor: 'a' }), NOW + 5)).toEqual({ kind: 'none' })
    expect(decideRotation(snap({ suppressedFor: 'z' }, { currentBlockedUntil: NOW + 5 })).kind).toBe('queue')
  })
})

describe('suppressionLifts', () => {
  const base = { current: 'a' as const, state: 'unknown' as const, blockedUntil: undefined, now: NOW }
  it('keeps the old lifts: the pane is elsewhere, or the account is free again', () => {
    expect(suppressionLifts({ suppressedFor: 'a' }, { ...base, current: 'b' })).toBe(true)
    expect(suppressionLifts({ suppressedFor: 'a' }, { ...base, state: 'available' })).toBe(true)
    // A failed switch (no time stored) waits for one of those.
    expect(suppressionLifts({ suppressedFor: 'a' }, base)).toBe(false)
    expect(suppressionLifts({ suppressedFor: undefined }, base)).toBe(false)
  })

  it('lifts a cancelled wait once its reset time passed and no block is live, also without usage samples', () => {
    // An account without usage samples stays `unknown` forever.
    expect(suppressionLifts({ suppressedFor: 'a', suppressedUntil: NOW + 1 }, base)).toBe(false)
    expect(suppressionLifts({ suppressedFor: 'a', suppressedUntil: NOW }, base)).toBe(true)
    // A block still live on the account keeps it.
    expect(suppressionLifts({ suppressedFor: 'a', suppressedUntil: NOW - 1 }, { ...base, blockedUntil: NOW + 60_000 })).toBe(false)
    expect(suppressionLifts({ suppressedFor: 'a', suppressedUntil: NOW - 1 }, { ...base, blockedUntil: NOW - 1 })).toBe(true)
  })
})

describe('decideSwitchNow', () => {
  it('moves an idle pane at once, without a prompt, and keeps the rotated-cycle record', () => {
    const action = decideSwitchNow(snap({ lastRotationCycle: 'old', paused: true }))
    expect(action).toEqual({ kind: 'queue', target: 'b', patch: { trigger: 'manual', handoffs: 'not-needed', target: 'b' } })
  })

  it('skips the notice wait in preparing but keeps its handoffs', () => {
    expect(decideSwitchNow(snap({ phase: 'preparing', noticeAt: NOW - 1, cycleKey: 'k', handoffDir: 'D:/h' }))).toMatchObject({
      kind: 'queue',
      patch: { trigger: 'manual', handoffs: 'written', cycleKey: 'k', lastRotationCycle: 'k' }
    })
  })

  it('never interrupts a turn and needs a free member', () => {
    expect(decideSwitchNow(snap({}, { agentState: 'working' }))).toMatchObject({ kind: 'queue', target: 'b' })
    expect(decideSwitchNow(snap({}, { agentState: 'blocked' }))).toMatchObject({ kind: 'queue', target: 'b' })
    expect(decideSwitchNow(snap({}, { next: { account: undefined } }))).toEqual({ kind: 'none' })
    expect(decideSwitchNow(snap({ phase: 'waiting-idle', target: 'b' }))).toEqual({ kind: 'none' })
    expect(decideSwitchNow(snap({ phase: 'waiting-reset' }))).toMatchObject({ kind: 'queue', target: 'b' })
  })
})

describe('afterTargetUnavailable', () => {
  it('re-picks once, then waits', () => {
    const s = snap({ phase: 'waiting-idle', target: 'b' }, { next: { account: 'c', state: 'unknown' } })
    expect(afterTargetUnavailable(s, 'b')).toEqual({ kind: 'queue', target: 'c', patch: { target: 'c', repicked: true } })
    const again = snap({ phase: 'waiting-idle', target: 'c', repicked: true }, { next: { account: 'd', state: 'available' } })
    expect(afterTargetUnavailable(again, 'c')).toMatchObject({ kind: 'wait-reset', patch: { waitingSince: NOW } })
    // The lookup still offering the failed member is no re-pick.
    expect(afterTargetUnavailable(snap({ phase: 'waiting-idle' }, { next: { account: 'b' } }), 'b').kind).toBe('wait-reset')
  })

  it('starts a re-entered wait afresh: the old resumeAt goes, waitingSince is now', () => {
    const old = { phase: 'waiting-idle' as const, target: 'c', repicked: true, resumeAt: NOW - 60_000, waitingSince: NOW - 3_600_000 }
    const action = afterTargetUnavailable(snap(old, { next: { account: undefined } }), 'c')
    expect(action.kind).toBe('wait-reset')
    if (action.kind !== 'wait-reset') return
    expect('resumeAt' in action.patch && action.patch.resumeAt === undefined).toBe(true)
    expect(action.patch.waitingSince).toBe(NOW)
  })
})

describe('afterSkippedTarget', () => {
  it('re-picks another free member without spending the one re-pick', () => {
    // The user skipped 'b' while its switch was queued; the runner dropped it.
    const s = snap({ phase: 'waiting-idle', target: undefined, skipped: ['b'] }, { next: { account: 'c', state: 'available' } })
    expect(afterSkippedTarget(s)).toEqual({ kind: 'queue', target: 'c', patch: { target: 'c' } })
    // Even after a target-unavailable re-pick was spent.
    const spent = snap({ phase: 'waiting-idle', target: 'b', skipped: ['b'], repicked: true }, { next: { account: 'c' } })
    expect(afterSkippedTarget(spent)).toEqual({ kind: 'queue', target: 'c', patch: { target: 'c' } })
  })

  it('waits for a reset only when nobody else is free, and never moves a paused pane', () => {
    const none = afterSkippedTarget(snap({ phase: 'waiting-idle', skipped: ['b'], resumeAt: NOW - 1 }, { next: { account: undefined } }))
    expect(none).toMatchObject({ kind: 'wait-reset', patch: { target: undefined, waitingSince: NOW } })
    if (none.kind === 'wait-reset') expect('resumeAt' in none.patch && none.patch.resumeAt === undefined).toBe(true)
    expect(afterSkippedTarget(snap({ phase: 'waiting-idle', skipped: ['b'], paused: true }, { next: { account: 'c' } }))).toEqual({ kind: 'none' })
    // A user's own queued pick keeps the pool out.
    expect(afterSkippedTarget(snap({ phase: 'waiting-idle', skipped: ['b'] }, { next: { account: 'c' }, pendingUser: true }))).toEqual({ kind: 'none' })
  })
})

describe('sessionResumed', () => {
  const switching = { ...initialRotation('p', 'a', 0), phase: 'switching' as const, fromGeneration: 4 }
  it('counts only a newer pty generation, once', () => {
    expect(sessionResumed(switching, 4)).toBe(false)
    expect(sessionResumed(switching, 5)).toBe(true)
    expect(sessionResumed(switching, 6)).toBe(false)
    expect(sessionResumed({ ...switching, fromGeneration: undefined }, 5)).toBe(false)
    expect(sessionResumed({ ...switching, resumedAt: 1 }, 6)).toBe(false)
    expect(sessionResumed(switching, undefined)).toBe(false)
    expect(sessionResumed({ ...switching, phase: 'idle' }, 5)).toBe(false)
    expect(sessionResumed(undefined, 5)).toBe(false)
  })
})

describe('pruneLeftAccounts', () => {
  it('forgets members whose block expired even if only partial usage is available', () => {
    const states: Record<string, 'available' | 'unknown' | 'unavailable'> = { a: 'available', b: 'unavailable', '': 'unknown' }
    expect(pruneLeftAccounts(['a', 'b', null], (m) => states[m ?? ''])).toEqual(['b'])
  })
})

describe('isLimitedSwitch', () => {
  it('needs a hard-limit/blocked trigger AND a live block on the source', () => {
    expect(isLimitedSwitch('hard-limit', 11, 10)).toBe(true)
    expect(isLimitedSwitch('blocked', 11, 10)).toBe(true)
    expect(isLimitedSwitch('hard-limit', undefined, 10)).toBe(false)
    expect(isLimitedSwitch('blocked', 10, 10)).toBe(false)
    // A blocked source with another trigger keeps the normal holds.
    expect(isLimitedSwitch('threshold', 11, 10)).toBe(false)
    expect(isLimitedSwitch(undefined, 11, 10)).toBe(false)
  })
  it('a reset cycle carries no trigger', () => {
    expect(initialRotation('p', null, 0).trigger).toBeUndefined()
  })
})
