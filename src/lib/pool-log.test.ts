import { describe, expect, it } from 'vitest'
import { poolErrorClass, poolLogLine, rotationLog } from './pool-log'

describe('poolLogLine', () => {
  it('only logs the trigger and numeric usage, never the source or a cycle key', () => {
    const r = { trigger: 'threshold' as const, fromAccount: 'profile@example.test', cycleKey: 'secret',
      reason: { window: 'five-hour' as const, pct: 89, threshold: 85, resetsAt: 2000, identity: 'secret' } }
    expect(rotationLog(r, 800_000)).toEqual({ trigger: 'threshold', window: 'five-hour', pct: 89, threshold: 85, minutesUntilReset: 20 })
    expect(rotationLog(r, 2_500_000).minutesUntilReset).toBe(0)
  })
  it('is one short JSON line with the pane prefix only', () => {
    const line = poolLogLine('85238ece-1111-2222', 'held', { hold: 'subagents', n: 2 })
    expect(JSON.parse(line)).toEqual({ pane: '85238ece', event: 'held', hold: 'subagents', n: 2 })
  })
  it('cuts long strings and removes newlines', () => {
    const line = poolLogLine('t', 'failed', { error: `a\nb${'x'.repeat(500)}` })
    const parsed = JSON.parse(line) as { error: string }
    expect(parsed.error.startsWith('a b')).toBe(true)
    expect(parsed.error.length).toBe(120)
    expect(line).not.toContain('\n')
  })
})

describe('poolErrorClass', () => {
  it('maps error text to a coarse class, never the text', () => {
    expect(poolErrorClass('Error: disk full')).toBe('disk')
    expect(poolErrorClass('Error: ENOENT: no such file C:\\Users\\x\\.claude')).toBe('not-found')
    expect(poolErrorClass('Access is denied. (os error 5)')).toBe('permission')
    expect(poolErrorClass('operation timed out')).toBe('timeout')
    expect(poolErrorClass('Cannot verify the conversation and working folder')).toBe('conversation')
    expect(poolErrorClass('Conversation unavailable. The pane was left unchanged.')).toBe('no-conversation')
    expect(poolErrorClass('The conversation changed while it was being copied')).toBe('changed')
    expect(poolErrorClass('The destination already contains a different conversation or companion file')).toBe('conflict')
    expect(poolErrorClass('The session store cannot be safely read')).toBe('store')
    expect(poolErrorClass('The login changed. Review the selected accounts.')).toBe('login')
    expect(poolErrorClass('Account profile no longer exists')).toBe('profile')
    expect(poolErrorClass('Wait for the running agent to report its current conversation before switching accounts.')).toBe('not-ready')
    expect(poolErrorClass('account alice@example.com broke')).toBe('other')
  })
})
