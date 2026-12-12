import { describe, expect, it, vi } from 'vitest'
import { runSwitch, type SwitchDeps } from './account-switch-runner'
import { SWITCH_IDLE_DWELL_MS, type PendingSwitch, type SwitchSnapshot } from './account-switch'

const NOW = 5_000_000

const pending: PendingSwitch = {
  terminalId: 't1',
  leafId: 'l1',
  agentId: 'claude-code',
  sessionId: 's1',
  generation: 2,
  from: 'work',
  to: 'private',
  source: 'user',
  queuedAt: NOW - 60_000
}

const idle: SwitchSnapshot = {
  agentState: 'idle',
  agentSinceMs: NOW - SWITCH_IDLE_DWELL_MS,
  focused: false,
  lastKeyAt: undefined,
  dirty: false,
  draft: false,
  subagents: 0,
  mounted: true
}

function deps(over: Partial<SwitchDeps> = {}): SwitchDeps {
  return {
    now: () => NOW,
    pane: () => ({ leafId: 'l1', agentId: 'claude-code', sessionId: 's1', accountId: 'work', generation: 2 }),
    snapshot: () => idle,
    current: () => true,
    transfer: vi.fn(async () => true),
    apply: vi.fn(),
    ...over
  }
}

describe('runSwitch', () => {
  it('copies the session, then rebinds the pane once it is truly done', async () => {
    const d = deps()
    expect(await runSwitch(pending, d)).toEqual({ kind: 'switched' })
    expect(d.transfer).toHaveBeenCalledWith('claude-code', 's1', 'work', 'private')
    expect(d.apply).toHaveBeenCalledWith(pending, true)
  })

  it('stays queued while the agent works, without copying', async () => {
    const d = deps({ snapshot: () => ({ ...idle, agentState: 'working' }) })
    expect(await runSwitch(pending, d)).toEqual({ kind: 'held', hold: 'agent-working' })
    expect(d.transfer).not.toHaveBeenCalled()
  })

  it('stays queued when a new turn starts during the copy', async () => {
    let calls = 0
    const d = deps({ snapshot: () => (calls++ === 0 ? idle : { ...idle, agentState: 'working' }) })
    expect(await runSwitch(pending, d)).toEqual({ kind: 'held', hold: 'agent-working' })
    expect(d.apply).not.toHaveBeenCalled()
  })

  it('drops the switch when the pane closed or its session changed', async () => {
    expect(await runSwitch(pending, deps({ pane: () => undefined }))).toEqual({ kind: 'dropped', reason: 'closed' })
    const changed = deps({ pane: () => ({ leafId: 'l1', agentId: 'claude-code', sessionId: 's9', accountId: 'work', generation: 2 }) })
    expect(await runSwitch(pending, changed)).toEqual({ kind: 'dropped', reason: 'session-changed' })
    expect(changed.transfer).not.toHaveBeenCalled()
  })

  it('drops the switch when the pane closed during the copy', async () => {
    let calls = 0
    const d = deps({ pane: () => (calls++ === 0 ? { leafId: 'l1', agentId: 'claude-code', sessionId: 's1', accountId: 'work', generation: 2 } : undefined) })
    expect(await runSwitch(pending, d)).toEqual({ kind: 'dropped', reason: 'closed' })
    expect(d.apply).not.toHaveBeenCalled()
  })

  it('keeps the old account and reports when the copy fails', async () => {
    const d = deps({ transfer: vi.fn(async () => { throw new Error('disk full') }) })
    expect(await runSwitch(pending, d)).toEqual({ kind: 'failed', error: 'Error: disk full' })
    expect(d.apply).not.toHaveBeenCalled()
  })

  it('restarts fresh on the new account when there is no transcript to carry', async () => {
    const d = deps({ transfer: vi.fn(async () => false) })
    expect(await runSwitch(pending, d)).toEqual({ kind: 'switched' })
    expect(d.apply).toHaveBeenCalledWith(pending, false)
  })

  it('does not apply a switch that was cancelled or replaced during the copy', async () => {
    let calls = 0
    const d = deps({ current: () => calls++ === 0 })
    expect(await runSwitch(pending, d)).toEqual({ kind: 'stale' })
    expect(d.apply).not.toHaveBeenCalled()
  })

  it('runs over subagents and a draft only when the user said "switch now"', async () => {
    const drafted = deps({ snapshot: () => ({ ...idle, draft: true }) })
    expect(await runSwitch(pending, drafted)).toEqual({ kind: 'held', hold: 'draft' })
    expect(await runSwitch({ ...pending, force: true }, deps({ snapshot: () => ({ ...idle, draft: true }) }))).toEqual({ kind: 'switched' })
    const busy = deps({ snapshot: () => ({ ...idle, subagents: 1 }) })
    expect(await runSwitch(pending, busy)).toEqual({ kind: 'held', hold: 'subagents' })
    const forced = deps({ snapshot: () => ({ ...idle, subagents: 1 }) })
    expect(await runSwitch({ ...pending, force: true }, forced)).toEqual({ kind: 'switched' })
    const working = deps({ snapshot: () => ({ ...idle, subagents: 1, agentState: 'working' }) })
    expect(await runSwitch({ ...pending, force: true }, working)).toEqual({ kind: 'held', hold: 'agent-working' })
  })

  it('SWA-114: drops a pool switch whose target turned unavailable, before or after the copy', async () => {
    const pool: PendingSwitch = { ...pending, source: 'pool' }
    const before = deps({ targetOk: () => false })
    expect(await runSwitch(pool, before)).toEqual({ kind: 'dropped', reason: 'target-unavailable' })
    expect(before.transfer).not.toHaveBeenCalled()
    let calls = 0
    const after = deps({ targetOk: () => calls++ === 0 })
    expect(await runSwitch(pool, after)).toEqual({ kind: 'dropped', reason: 'target-unavailable' })
    expect(after.apply).not.toHaveBeenCalled()
    // A user pick is never second-guessed.
    expect(await runSwitch(pending, deps({ targetOk: () => false }))).toEqual({ kind: 'switched' })
  })
})
