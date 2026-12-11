import { describe, expect, it } from 'vitest'
import { canTransition, cycleKeyFor, initialRotation, isSkipped, resetRotation, withPhase } from './pool-rotation'

describe('pool rotation contract', () => {
  it('allows the forward path and idle from everywhere', () => {
    expect(canTransition('idle', 'preparing')).toBe(true)
    expect(canTransition('preparing', 'waiting-idle')).toBe(true)
    expect(canTransition('waiting-idle', 'switching')).toBe(true)
    expect(canTransition('switching', 'idle')).toBe(true)
    expect(canTransition('waiting-reset', 'waiting-idle')).toBe(true)
    for (const p of ['preparing', 'waiting-idle', 'switching', 'waiting-reset'] as const) expect(canTransition(p, 'idle')).toBe(true)
  })

  it('refuses skips and self moves', () => {
    expect(canTransition('idle', 'switching')).toBe(false)
    expect(canTransition('preparing', 'switching')).toBe(false)
    expect(canTransition('idle', 'idle')).toBe(false)
  })

  it('withPhase keeps identity on a refused move', () => {
    const r = initialRotation('p', 'a', 1)
    expect(withPhase(r, 'switching', 2)).toBe(r)
    const next = withPhase(r, 'preparing', 2, { cycleKey: 'k' })
    expect(next).toMatchObject({ phase: 'preparing', phaseAt: 2, cycleKey: 'k' })
  })

  it('reset keeps cross-cycle memory and drops cycle fields', () => {
    const r = {
      ...initialRotation('p', 'a', 1),
      phase: 'switching' as const,
      paused: true,
      lastNoticeCycle: 'c',
      leftAccounts: ['a'],
      suppressedFor: 'b',
      target: 'b',
      handoffDir: 'x',
      skipped: [null]
    }
    const reset = resetRotation(r, 5, 'b')
    expect(reset).toMatchObject({ phase: 'idle', phaseAt: 5, fromAccount: 'b', paused: true, lastNoticeCycle: 'c', leftAccounts: ['a'], suppressedFor: 'b', skipped: [] })
    expect(reset.target).toBeUndefined()
    expect(reset.handoffDir).toBeUndefined()
  })

  it('cycle key and skip lookup', () => {
    expect(cycleKeyFor(null, 'five-hour', undefined)).toBe('|five-hour|none')
    expect(cycleKeyFor('a', 'seven-day', 9)).toBe('a|seven-day|9')
    const r = { ...initialRotation('p', 'a', 1), skipped: [null], leftAccounts: ['c'] }
    expect(isSkipped(r, null)).toBe(true)
    expect(isSkipped(r, 'c')).toBe(true)
    expect(isSkipped(r, 'b')).toBe(false)
    expect(isSkipped(undefined, 'b')).toBe(false)
  })
})
