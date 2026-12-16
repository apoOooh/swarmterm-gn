import { describe, expect, it } from 'vitest'
import { NEAR_MARGIN, POLL_BASE_MS, POLL_MAX_BACKOFF_MS, POLL_NEAR_MS, nextPollDelay, pooledClaudeMembers } from './pool-usage-poll'

describe('nextPollDelay', () => {
  it('polls at the base rate when usage is unknown or low', () => {
    expect(nextPollDelay(undefined, 90, 0)).toBe(POLL_BASE_MS)
    expect(nextPollDelay({ fiveHour: { pct: 10 }, at: 1 }, 90, 0)).toBe(POLL_BASE_MS)
  })
  it('polls faster near the threshold in either window', () => {
    expect(nextPollDelay({ fiveHour: { pct: 90 - NEAR_MARGIN }, at: 1 }, 90, 0)).toBe(POLL_NEAR_MS)
    expect(nextPollDelay({ sevenDay: { pct: 95 }, at: 1 }, 90, 0)).toBe(POLL_NEAR_MS)
  })
  it('backs off on failures, capped', () => {
    expect(nextPollDelay(undefined, 90, 1)).toBe(POLL_BASE_MS)
    expect(nextPollDelay(undefined, 90, 2)).toBe(2 * POLL_BASE_MS)
    expect(nextPollDelay({ fiveHour: { pct: 99 }, at: 1 }, 90, 3)).toBe(4 * POLL_BASE_MS)
    expect(nextPollDelay(undefined, 90, 50)).toBe(POLL_MAX_BACKOFF_MS)
  })
})

describe('pooledClaudeMembers', () => {
  it('collects Claude members once with their lowest threshold', () => {
    const members = pooledClaudeMembers([
      { provider: 'claude-code', members: [null, 'a'], threshold: 90 },
      { provider: 'claude-code', members: ['a', 'b'], threshold: 80 },
      { provider: 'codex', members: ['c'], threshold: 50 }
    ])
    expect([...members]).toEqual([[null, 90], ['a', 80], ['b', 80]])
  })
})
