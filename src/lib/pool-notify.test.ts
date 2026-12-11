import { describe, expect, it } from 'vitest'
import { DEFAULT_NOTIFICATION_PREFS } from './notification-pref'
import { rotationAlerts, rotationEntry, rotationTitle } from './pool-notify'

describe('pool notifications', () => {
  it('builds a pool center entry', () => {
    expect(rotationEntry('t1', 'pane', { kind: 'resumed' }, 5)).toEqual({ kind: 'pool', terminalId: 't1', title: rotationTitle({ kind: 'resumed' }), detail: 'pane', at: 5 })
    expect(rotationTitle({ kind: 'switched', from: 'A', to: 'B' })).toContain('from A to B')
    expect(rotationTitle({ kind: 'exhausted' })).toBe('Account pool: all accounts used up')
  })

  it('alerts per switch; failures always', () => {
    const off = { ...DEFAULT_NOTIFICATION_PREFS, pool: { switched: false, exhausted: false, resumed: false } }
    expect(rotationAlerts(off, { kind: 'switched', from: 'a', to: 'b' })).toBe(false)
    expect(rotationAlerts(off, { kind: 'failed', error: 'x' })).toBe(true)
    expect(rotationAlerts(off, { kind: 'continue-not-sent', error: 'x' })).toBe(true)
    expect(rotationTitle({ kind: 'continue-not-sent', error: 'gone' })).toBe('Account pool: switched, but the continue prompt was not sent (gone)')
    expect(rotationAlerts(DEFAULT_NOTIFICATION_PREFS, { kind: 'exhausted' })).toBe(true)
    expect(rotationAlerts(off, { kind: 'available' })).toBe(false)
    expect(rotationAlerts(off, { kind: 'resume-failed', error: 'x' })).toBe(true)
    expect(rotationTitle({ kind: 'available' })).toBe('Account pool: an account is free again')
  })
})
