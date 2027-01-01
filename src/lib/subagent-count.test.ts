import { describe, expect, it } from 'vitest'
import { SUBAGENT_STALE_MS, applySubagentEdge, poolBackgroundWork, runningSubagents, type SubagentEntry } from './subagent-count'

describe('pool background work', () => {
  const agent = { generation: 1, count: 1, lastEdgeAt: 0 }
  const idle = { commands: '', generation: 1, limited: false, now: SUBAGENT_STALE_MS + 5, screen: '' }
  it('keeps waiting at a threshold for a long helper but ignores stale counts at a hard limit', () => {
    expect(poolBackgroundWork({ ...idle, agent })).toBeTruthy()
    expect(poolBackgroundWork({ ...idle, agent, generation: 2 })).toBe('')
    expect(poolBackgroundWork({ ...idle, agent, limited: true })).toBe('')
    expect(poolBackgroundWork({ ...idle, agent, limited: true, now: 10 })).toBeTruthy()
    expect(poolBackgroundWork({ ...idle, agent: { ...agent, interrupted: true }, limited: true, now: 10 })).toBe('')
  })
  it.each(['← 3 agents · ? for shortcuts', '⏵⏵ auto mode on · 1 shell · ↓ to manage', '7 backgrou\n nd commands', '1 agent running'])(
    'protects current Claude footer activity after a limit or helper stop (%s)', footer => {
      const screen = '──────────\n❯\u00a0\n──────────\n' + footer
      expect(poolBackgroundWork({ ...idle, limited: true, screen })).toBeTruthy()
    })
  it('ignores transcript text, drafts, cumulative agent statistics and zero counts', () => {
    const screen = '← 3 agents\n──────────\n❯ 7 background commands\n──────────\n← for agents · agents 3 (≈34k, ≈$1.23) · 0 shells'
    expect(poolBackgroundWork({ ...idle, screen })).toBe('')
    expect(poolBackgroundWork({ ...idle, screen: '7 background commands' })).toBe('')
  })
})

describe('subagent count', () => {
  it('counts starts and stops of one pane generation', () => {
    let e: SubagentEntry | undefined
    e = applySubagentEdge(e, { generation: 1, edge: 'start' }, 0)
    e = applySubagentEdge(e, { generation: 1, edge: 'start' }, 10)
    expect(runningSubagents(e, 1, 20)).toBe(2)
    e = applySubagentEdge(e, { generation: 1, edge: 'stop' }, 30)
    expect(runningSubagents(e, 1, 40)).toBe(1)
  })

  it('never goes below zero on an unmatched stop', () => {
    const e = applySubagentEdge(undefined, { generation: 1, edge: 'stop' }, 0)
    expect(runningSubagents(e, 1, 0)).toBe(0)
  })

  it('starts over for a new pane generation, since the respawn ended them', () => {
    const e = applySubagentEdge(undefined, { generation: 1, edge: 'start' }, 0)
    expect(runningSubagents(e, 2, 0)).toBe(0)
    const next = applySubagentEdge(e, { generation: 2, edge: 'start' }, 5)
    expect(runningSubagents(next, 2, 5)).toBe(1)
  })

  it("keeps counting across the main agent's Stop: background subagents outlive the turn", () => {
    // There is no reset edge on purpose; only SubagentStop or staleness ends a count.
    const e = applySubagentEdge(undefined, { generation: 1, edge: 'start' }, 0)
    expect(runningSubagents(e, 1, 60_000)).toBe(1)
  })

  it('forgets a count that has seen no edge for a long time (a lost stop)', () => {
    const e = applySubagentEdge(undefined, { generation: 1, edge: 'start' }, 0)
    expect(runningSubagents(e, 1, SUBAGENT_STALE_MS - 1)).toBe(1)
    expect(runningSubagents(e, 1, SUBAGENT_STALE_MS)).toBe(0)
  })
})
