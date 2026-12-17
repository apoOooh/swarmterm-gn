import { describe, expect, it } from 'vitest'
import { poolErrorClass, poolLogLine } from './pool-log'

describe('poolLogLine', () => {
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
    expect(poolErrorClass('account alice@example.com broke')).toBe('other')
  })
})
