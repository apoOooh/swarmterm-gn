import { describe, expect, it } from 'vitest'
import { SUBAGENT_STALE_MS, applySubagentEdge, runningSubagents, type SubagentEntry } from './subagent-count'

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
