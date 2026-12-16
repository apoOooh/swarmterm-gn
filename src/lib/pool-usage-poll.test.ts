import { describe, expect, it } from 'vitest'
import { POLL_BASE_MS, POLL_MAX_BACKOFF_MS, STALE_SAMPLE_MS, membersToPoll, nextPollDelay, pooledClaudeMembers, runningClaudeAccounts } from './pool-usage-poll'

describe('nextPollDelay', () => {
  it('polls at the base rate without failures', () => {
    expect(nextPollDelay(0)).toBe(POLL_BASE_MS)
  })
  it('backs off on failures, capped', () => {
    expect(nextPollDelay(1)).toBe(POLL_BASE_MS)
    expect(nextPollDelay(2)).toBe(2 * POLL_BASE_MS)
    expect(nextPollDelay(3)).toBe(4 * POLL_BASE_MS)
    expect(nextPollDelay(50)).toBe(POLL_MAX_BACKOFF_MS)
  })
})

describe('member selection', () => {
  it('collects Claude members once', () => {
    const members = pooledClaudeMembers([
      { provider: 'claude-code', members: [null, 'a'] },
      { provider: 'claude-code', members: ['a', 'b'] },
      { provider: 'codex', members: ['c'] }
    ])
    expect([...members]).toEqual([null, 'a', 'b'])
  })
  it('names the accounts of Claude panes only, default profile as null', () => {
    const running = runningClaudeAccounts([
      { agentId: 'claude-code', accountId: 'a' },
      { agentId: 'claude-code' },
      { agentId: 'codex', accountId: 'b' },
      {}
    ])
    expect([...running]).toEqual(['a', null])
  })
  it('polls members without a running Claude pane, and running ones whose sample is stale', () => {
    const now = 1_000_000_000
    const fresh = (): number => now - 60_000
    expect(membersToPoll([null, 'a', 'b'], new Set(['a', null]), fresh, now)).toEqual(['b'])
    expect(membersToPoll([null, 'a'], new Set(), fresh, now)).toEqual([null, 'a'])
    // A pane that cannot report (old CLI, no mod): no or an old sample.
    const at: Record<string, number> = { a: now - STALE_SAMPLE_MS - 1, b: now - STALE_SAMPLE_MS }
    expect(membersToPoll(['a', 'b', 'c'], new Set(['a', 'b', 'c']), m => at[m ?? ''], now)).toEqual(['a', 'c'])
  })
})
