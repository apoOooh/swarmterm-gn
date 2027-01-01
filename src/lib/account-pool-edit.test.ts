import { describe, expect, it } from 'vitest'
import {
  POOL_RISK_ACK_KEY, acknowledgePoolRisk, addMember, draftFromPool, eligibleMembers, moveMember, newPoolDraft,
  poolRiskAcknowledged, removeMember, validateDraft, type PoolDraft
} from './account-pool-edit'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const CODEX = '33333333-3333-4333-8333-333333333333'
const accounts = [
  { id: A, agentId: 'claude-code' },
  { id: B, agentId: 'claude-code' },
  { id: CODEX, agentId: 'codex' }
]
it('does not offer a named alias of the default profile for rotation', () => {
  const aliases = [{ ...accounts[0], aliasesDefault: true }]
  expect(eligibleMembers([], aliases)).toEqual([null])
  expect(validateDraft(draft(), aliases)).toMatch(/default account folder/)
})

const draft = (patch: Partial<PoolDraft> = {}): PoolDraft => ({ ...newPoolDraft(), name: 'Work', members: [null, A], ...patch })

describe('eligibleMembers', () => {
  it('offers Default and Claude profiles not yet in the pool, never Codex', () => {
    expect(eligibleMembers([], accounts)).toEqual([null, A, B])
    expect(eligibleMembers([A, null], accounts)).toEqual([B])
  })
})

describe('member order', () => {
  it('moves up and down and ignores moves past the ends', () => {
    expect(moveMember([null, A, B], 2, -1)).toEqual([null, B, A])
    expect(moveMember([null, A, B], 0, 1)).toEqual([A, null, B])
    expect(moveMember([null, A], 0, -1)).toEqual([null, A])
    expect(moveMember([null, A], 1, 1)).toEqual([null, A])
  })
  it('adds once and removes by index', () => {
    expect(addMember([A], A)).toEqual([A])
    expect(addMember([A], null)).toEqual([A, null])
    expect(removeMember([A, null, B], 1)).toEqual([A, B])
  })
})

describe('validateDraft (mirrors valid_structure)', () => {
  it('keeps existing five-hour settings and defaults missing weekly thresholds independently', () => {
    expect(newPoolDraft()).toMatchObject({ threshold: 85, weeklyThreshold: 95 })
    const legacy = { id: 'existing', provider: 'claude-code' as const, name: 'Work', members: [null],
      threshold: 73, whenExhausted: 'resume' as const }
    expect(draftFromPool(legacy)).toMatchObject({ threshold: 73, weeklyThreshold: 95 })
    expect(draftFromPool({ ...legacy, weeklyThreshold: 86 })).toMatchObject({ threshold: 73, weeklyThreshold: 86 })
  })

  it('accepts a sane draft', () => {
    expect(validateDraft(draft(), accounts)).toBeNull()
  })
  it('checks the name', () => {
    expect(validateDraft(draft({ name: '  ' }), accounts)).toMatch(/name/)
    expect(validateDraft(draft({ name: 'x'.repeat(64) }), accounts)).toBeNull()
    expect(validateDraft(draft({ name: 'x'.repeat(65) }), accounts)).toMatch(/64/)
    expect(validateDraft(draft({ name: 'a\u0007b' }), accounts)).toMatch(/control/)
  })
  it('checks the members', () => {
    expect(validateDraft(draft({ members: [] }), accounts)).toMatch(/at least one/)
    expect(validateDraft(draft({ members: [A, A] }), accounts)).toMatch(/twice/)
    expect(validateDraft(draft({ members: [CODEX] }), accounts)).toMatch(/Claude Code/)
    expect(validateDraft(draft({ members: ['gone'] }), accounts)).toMatch(/Claude Code/)
  })
  it('checks threshold and exhausted mode', () => {
    for (const weeklyThreshold of [49, 100, 72.5, NaN]) {
      expect(validateDraft(draft({ weeklyThreshold }), accounts)).toMatch(/weekly threshold.*50 to 99/i)
    }
    expect(validateDraft(draft({ weeklyThreshold: 99 }), accounts)).toBeNull()
    expect(validateDraft(draft({ threshold: 49 }), accounts)).toMatch(/50 to 99/)
    expect(validateDraft(draft({ threshold: 100 }), accounts)).toMatch(/50 to 99/)
    expect(validateDraft(draft({ threshold: 72.5 }), accounts)).toMatch(/50 to 99/)
    expect(validateDraft(draft({ threshold: 50 }), accounts)).toBeNull()
    expect(validateDraft(draft({ whenExhausted: 'other' as never }), accounts)).toMatch(/used up/)
  })
})

describe('terms-risk acknowledgement', () => {
  it('is stored once in localStorage', () => {
    const map = new Map<string, string>()
    const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, v) } }
    expect(poolRiskAcknowledged(storage)).toBe(false)
    acknowledgePoolRisk(storage)
    expect(map.get(POOL_RISK_ACK_KEY)).toBe('1')
    expect(poolRiskAcknowledged(storage)).toBe(true)
  })
})
