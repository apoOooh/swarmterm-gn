import { describe, expect, it } from 'vitest'
import type { AccountPool } from '@/tauri/accounts'
import type { MemberInput, MemberLookup } from './account-pool'
import { initialRotation, type PoolRotation } from './pool-rotation'
import { armVerdict, crossedWindow, lookupWithout, shouldArm, type ArmCheck } from './pool-wrapup'

const NOW = 1_765_400_000_000
const RESET = NOW / 1000 + 3600
const SESSION = '11111111-2222-4333-8444-555555555555'

const pool: AccountPool = { id: 'p', name: 'Pool', provider: 'claude-code', members: [null, 'b', 'c'], threshold: 80, whenExhausted: 'resume' }

const free: MemberInput = { status: 'connected', usage: { fiveHour: { pct: 10, resetsAt: RESET }, sevenDay: { pct: 10, resetsAt: RESET + 86400 }, at: NOW } }
const full: MemberInput = { status: 'connected', usage: { fiveHour: { pct: 95, resetsAt: RESET }, at: NOW } }

function lookupOf(map: Record<string, MemberInput | undefined>): MemberLookup {
  return (m) => map[m ?? '']
}

function check(over: Partial<ArmCheck> = {}): ArmCheck {
  return {
    pool,
    account: null,
    agentId: 'claude-code',
    sessionId: SESSION,
    spawnId: 'g1',
    rotation: initialRotation('p', null, NOW),
    usage: { fiveHour: { pct: 85, resetsAt: RESET }, sevenDay: { pct: 20, resetsAt: RESET + 86400 }, at: NOW },
    lookup: lookupOf({ '': full, b: free, c: free }),
    nowMs: NOW,
    ...over
  }
}

describe('crossedWindow', () => {
  it('reports the five-hour window first, then the weekly one', () => {
    expect(crossedWindow({ fiveHour: { pct: 80, resetsAt: RESET }, at: NOW }, pool, NOW)).toEqual({ window: 'five-hour', resetsAt: RESET, pct: 80, threshold: 80 })
    expect(crossedWindow({ fiveHour: { pct: 10 }, sevenDay: { pct: 90, resetsAt: RESET }, at: NOW }, { ...pool, weeklyThreshold: 88 }, NOW)).toEqual({ window: 'seven-day', resetsAt: RESET, pct: 90, threshold: 88 })
  })
  it('ignores windows below the threshold, expired or invalid', () => {
    expect(crossedWindow({ fiveHour: { pct: 79, resetsAt: RESET }, at: NOW }, pool, NOW)).toBeUndefined()
    expect(crossedWindow({ fiveHour: { pct: 99, resetsAt: NOW / 1000 - 1 }, at: NOW }, pool, NOW)).toBeUndefined()
    expect(crossedWindow({ fiveHour: { pct: 120 }, at: NOW }, pool, NOW)).toBeUndefined()
    expect(crossedWindow(undefined, pool, NOW)).toBeUndefined()
  })
  it('counts a full window without a reported reset', () => {
    expect(crossedWindow({ fiveHour: { pct: 90, resetsAt: null }, at: NOW }, pool, NOW)).toEqual({ window: 'five-hour', resetsAt: undefined, pct: 90, threshold: 80 })
  })
})

describe('lookupWithout', () => {
  it('hides skipped and left members', () => {
    const r: PoolRotation = { ...initialRotation('p', null, NOW), skipped: ['b'], leftAccounts: ['c'] }
    const l = lookupWithout(lookupOf({ '': free, b: free, c: free }), r)
    expect(l('b')).toBeUndefined()
    expect(l('c')).toBeUndefined()
    expect(l(null)).toBe(free)
  })
})

describe('shouldArm', () => {
  it('skips near resets inclusively without hiding a second qualifying window', () => {
    const due = NOW / 1000 + 20 * 60
    const arm = (five: number, seven: number) => shouldArm(check({
      usage: { at: NOW, fiveHour: { pct: 91, resetsAt: five }, sevenDay: { pct: seven, resetsAt: RESET } }
    }))
    expect(arm(due + 1, 94)).toEqual({ cycleKey: `|five-hour|${due + 1}` })
    expect(arm(due, 94)).toBeNull()
    expect(arm(due, 95)).toEqual({ cycleKey: `|seven-day|${RESET}` })
    expect(shouldArm(check({
      rotation: { ...initialRotation('p', null, NOW), lastNoticeCycle: `|five-hour|${due}`, lastRotationCycle: `|seven-day|${RESET}` },
      usage: { at: NOW, fiveHour: { pct: 91, resetsAt: due }, sevenDay: { pct: 95, resetsAt: RESET } }
    }))).toBeNull()
  })

  it('arms once a window crosses the threshold and another member is usable', () => {
    expect(shouldArm(check())).toEqual({ cycleKey: `|five-hour|${RESET}` })
  })
  it('counts an unknown member as a next account', () => {
    expect(shouldArm(check({ lookup: lookupOf({ '': full, b: {} }) }))).not.toBeNull()
  })
  it('stays quiet without a next account (keep working)', () => {
    expect(shouldArm(check({ lookup: lookupOf({ '': full, b: full, c: full }) }))).toBeNull()
    // Every other member skipped or left this cycle.
    const r: PoolRotation = { ...initialRotation('p', null, NOW), skipped: ['b'], leftAccounts: ['c'] }
    expect(shouldArm(check({ rotation: r }))).toBeNull()
  })
  it('needs a Claude pane with a session and a generation', () => {
    expect(shouldArm(check({ agentId: 'codex' }))).toBeNull()
    expect(shouldArm(check({ sessionId: undefined }))).toBeNull()
    expect(shouldArm(check({ sessionId: 'nope' }))).toBeNull()
    expect(shouldArm(check({ spawnId: undefined }))).toBeNull()
  })
  it('needs the idle phase, no pause, and a new cycle', () => {
    expect(shouldArm(check({ rotation: undefined }))).toBeNull()
    expect(shouldArm(check({ rotation: { ...initialRotation('p', null, NOW), phase: 'preparing' } }))).toBeNull()
    expect(shouldArm(check({ rotation: { ...initialRotation('p', null, NOW), paused: true } }))).toBeNull()
    expect(shouldArm(check({ rotation: { ...initialRotation('p', null, NOW), lastNoticeCycle: `|five-hour|${RESET}` } }))).toBeNull()
    // The next cycle (later reset) gets its notice again.
    expect(shouldArm(check({ rotation: { ...initialRotation('p', null, NOW), lastNoticeCycle: `|five-hour|${RESET - 18000}` } }))).not.toBeNull()
  })
  it('stays quiet below the threshold or with an expired sample', () => {
    expect(shouldArm(check({ usage: { fiveHour: { pct: 50, resetsAt: RESET }, at: NOW } }))).toBeNull()
    expect(shouldArm(check({ usage: { fiveHour: { pct: 95, resetsAt: NOW / 1000 - 5 }, at: NOW } }))).toBeNull()
    expect(shouldArm(check({ usage: undefined }))).toBeNull()
  })
  it('respects the SWA-114 guards (suppression, rotated cycle, fresh sample)', () => {
    const base = initialRotation('p', null, NOW)
    expect(shouldArm(check({ rotation: { ...base, suppressedFor: null } }))).toBeNull()
    // Suppression of another account does not block this one.
    expect(shouldArm(check({ rotation: { ...base, suppressedFor: 'b' } }))).not.toBeNull()
    const rotated = { ...base, lastRotationCycle: `|five-hour|${RESET}` } as PoolRotation
    expect(shouldArm(check({ rotation: rotated }))).toBeNull()
    // A sample from before the last switch is the old account's: no arm.
    const switched = { ...base, lastSwitchedAt: NOW } as PoolRotation
    expect(shouldArm(check({ rotation: switched }))).toBeNull()
    expect(shouldArm(check({ rotation: switched, nowMs: NOW + 1, usage: { fiveHour: { pct: 85, resetsAt: RESET }, at: NOW + 1 } }))).not.toBeNull()
    expect(shouldArm(check({ rotation: switched, usage: undefined }))).toBeNull()
  })
  it('uses the account in the cycle key', () => {
    expect(shouldArm(check({ account: 'b', lookup: lookupOf({ '': free, b: full, c: free }) }))).toEqual({ cycleKey: `b|five-hour|${RESET}` })
  })
})

describe('armVerdict (SWA-119)', () => {
  const KEY = `|five-hour|${RESET}`
  it('arms when a next member exists', () => {
    expect(armVerdict(check())).toMatchObject({ kind: 'arm', cycleKey: KEY })
  })
  it('reports stuck when every other member is full, with the earliest reset', () => {
    expect(armVerdict(check({ lookup: lookupOf({ '': full, b: full, c: full }) }))).toEqual({ kind: 'stuck', cycleKey: KEY, earliestFree: RESET * 1000 })
  })
  it('reports stuck when the only other members are skipped or left', () => {
    const r: PoolRotation = { ...initialRotation('p', null, NOW), skipped: ['b'], leftAccounts: ['c'] }
    expect(armVerdict(check({ rotation: r }))?.kind).toBe('stuck')
  })
  it('reports stuck for a one-member pool, without a known reset', () => {
    const solo: AccountPool = { ...pool, members: [null] }
    const noReset: MemberInput = { status: 'connected', usage: { fiveHour: { pct: 95, resetsAt: null }, at: NOW } }
    expect(armVerdict(check({ pool: solo, lookup: lookupOf({ '': noReset }), usage: { fiveHour: { pct: 95, resetsAt: null }, at: NOW } }))).toEqual({ kind: 'stuck', cycleKey: `|five-hour|none:${NOW}` })
  })
  it('shows stuck without a session, but never arms without one', () => {
    expect(armVerdict(check({ sessionId: undefined, lookup: lookupOf({ '': full, b: full, c: full }) }))?.kind).toBe('stuck')
    expect(armVerdict(check({ sessionId: undefined }))).toBeNull()
    expect(armVerdict(check({ spawnId: undefined }))).toBeNull()
  })
  it('says nothing below the threshold, paused, outside idle, for Codex or a rotated cycle', () => {
    const allFull = lookupOf({ '': full, b: full, c: full })
    expect(armVerdict(check({ lookup: allFull, usage: { fiveHour: { pct: 10, resetsAt: RESET }, at: NOW } }))).toBeNull()
    expect(armVerdict(check({ lookup: allFull, rotation: { ...initialRotation('p', null, NOW), paused: true } }))).toBeNull()
    expect(armVerdict(check({ lookup: allFull, rotation: { ...initialRotation('p', null, NOW), phase: 'waiting-reset' } }))).toBeNull()
    expect(armVerdict(check({ lookup: allFull, agentId: 'codex' }))).toBeNull()
    expect(armVerdict(check({ lookup: allFull, rotation: { ...initialRotation('p', null, NOW), lastRotationCycle: KEY } }))).toBeNull()
  })
})

it('bounds uncertain readings and allows a later unknown-reset cycle', () => {
  const usage = { fiveHour: { pct: 95 }, at: NOW }
  const first = shouldArm(check({ usage }))!
  const later = NOW + 10 * 86400_000
  expect(shouldArm(check({ usage, nowMs: later }))).toBeNull()
  expect(shouldArm(check({ usage: { ...usage, at: later }, nowMs: later }))?.cycleKey).not.toBe(first.cycleKey)
})
