import { describe, expect, it } from 'vitest'
import { POLL_BASE_MS, POLL_MAX_BACKOFF_MS, membersToPoll, nextPollDelay, pooledClaudeMembers, runningClaudeAccounts } from './pool-usage-poll'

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
  it('polls only members without a running Claude pane', () => {
    expect(membersToPoll([null, 'a', 'b'], new Set(['a', null]))).toEqual(['b'])
    expect(membersToPoll([null, 'a'], new Set())).toEqual([null, 'a'])
  })
})
