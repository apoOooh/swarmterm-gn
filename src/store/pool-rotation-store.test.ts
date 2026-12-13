import { beforeEach, describe, expect, it, vi } from 'vitest'
import { usePoolRotationStore } from './pool-rotation-store'

const s = () => usePoolRotationStore.getState()

describe('pool rotation store', () => {
  beforeEach(() => usePoolRotationStore.setState({ byId: {}, handlers: {} }))

  it('ensure creates once per pool and replaces on a pool change', () => {
    const a = s().ensure('t1', 'p1', 'a', 1)
    expect(s().ensure('t1', 'p1', 'b', 2)).toBe(a)
    expect(s().ensure('t1', 'p2', 'b', 3)).toMatchObject({ poolId: 'p2', fromAccount: 'b' })
  })

  it('setPhase is guarded', () => {
    s().ensure('t1', 'p1', 'a', 1)
    expect(s().setPhase('t1', 'switching')).toBe(false)
    expect(s().setPhase('t1', 'preparing', { cycleKey: 'k' }, 5)).toBe(true)
    expect(s().get('t1')).toMatchObject({ phase: 'preparing', phaseAt: 5, cycleKey: 'k' })
    expect(s().setPhase('nope', 'preparing')).toBe(false)
  })

  it('reset and drop', () => {
    s().ensure('t1', 'p1', 'a', 1)
    s().setPhase('t1', 'preparing', { lastNoticeCycle: 'c', handoffDir: 'd' })
    s().reset('t1', 'b', 9)
    expect(s().get('t1')).toMatchObject({ phase: 'idle', fromAccount: 'b', lastNoticeCycle: 'c' })
    expect(s().get('t1')?.handoffDir).toBeUndefined()
    s().drop('t1')
    expect(s().get('t1')).toBeUndefined()
  })

  it('skipTarget moves the target into skipped; pause toggles', () => {
    s().ensure('t1', 'p1', 'a', 1)
    s().patch('t1', { target: null })
    s().skipTarget('t1')
    expect(s().get('t1')).toMatchObject({ skipped: [null] })
    expect(s().get('t1')?.target).toBeUndefined()
    s().setPaused('t1', true)
    expect(s().get('t1')?.paused).toBe(true)
  })

  it('skipTarget without a chosen target skips the member the menu named (SWA-116)', () => {
    s().ensure('t2', 'p1', 'a', 1)
    s().skipTarget('t2')
    expect(s().get('t2')?.skipped).toEqual([])
    s().skipTarget('t2', 'b')
    s().skipTarget('t2', 'b')
    expect(s().get('t2')?.skipped).toEqual(['b'])
    s().patch('t2', { target: 'c' })
    s().skipTarget('t2', 'b')
    expect(s().get('t2')).toMatchObject({ skipped: ['b', 'c'], target: undefined })
  })

  it('pausing a preparing pane ends its cycle; other phases keep going', () => {
    s().ensure('t3', 'p1', 'a', 1)
    s().setPhase('t3', 'preparing', { cycleKey: 'k', lastNoticeCycle: 'k', handoffDir: 'd' })
    const paused = vi.fn()
    s().setHandlers({ paused })
    s().setPaused('t3', true)
    expect(s().get('t3')).toMatchObject({ phase: 'idle', paused: true })
    expect(s().get('t3')?.handoffDir).toBeUndefined()
    // SWA-119: the cycle's notice is forgotten, so a resume in the same
    // window arms it again; the wrap-up runtime disarms the slot at once.
    expect(s().get('t3')?.lastNoticeCycle).toBeUndefined()
    expect(paused).toHaveBeenCalledWith('t3')
    s().setPaused('t3', false)
    s().setPhase('t3', 'waiting-idle', { target: 'b' })
    s().setPaused('t3', true)
    expect(s().get('t3')).toMatchObject({ phase: 'waiting-idle', paused: true, target: 'b' })
    expect(paused).toHaveBeenCalledTimes(1)
    // A preparing cycle that never armed a notice keeps the earlier one spent.
    s().ensure('t4', 'p1', 'a', 1)
    s().setPhase('t4', 'preparing', { cycleKey: 'limit', lastNoticeCycle: 'old' })
    s().setPaused('t4', true)
    expect(s().get('t4')?.lastNoticeCycle).toBe('old')
  })

  it('switchNow and cancelWait call registered handlers only', () => {
    s().switchNow('t1')
    const switchNow = vi.fn()
    const cancelWait = vi.fn()
    s().setHandlers({ switchNow })
    s().setHandlers({ cancelWait })
    s().switchNow('t1')
    s().cancelWait('t1')
    expect(switchNow).toHaveBeenCalledWith('t1')
    expect(cancelWait).toHaveBeenCalledWith('t1')
  })
})
