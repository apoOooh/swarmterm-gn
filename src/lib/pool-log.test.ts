import { describe, expect, it } from 'vitest'
import { poolLogLine } from './pool-log'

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
