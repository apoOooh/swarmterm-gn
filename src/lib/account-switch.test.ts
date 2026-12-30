import { describe, expect, it } from 'vitest'
import {
  SWITCH_IDLE_DWELL_MS,
  LIMITED_HOLD_MAX_MS,
  waiveHolds,
  holdShort,
  invalidates,
  requestSwitch,
  switchHold,
  switchLabel,
  type PendingSwitch,
  type SwitchSnapshot
} from './account-switch'

const NOW = 1_000_000

const pending = (over: Partial<PendingSwitch> = {}): PendingSwitch => ({
  terminalId: 't1',
  leafId: 'l1',
  agentId: 'claude-code',
  sessionId: 's1',
  generation: 3,
  from: 'work',
  to: 'private',
  source: 'user',
  queuedAt: NOW - 10_000,
  ...over
})

const idle = (over: Partial<SwitchSnapshot> = {}): SwitchSnapshot => ({
  agentState: 'idle',
  agentSinceMs: NOW - SWITCH_IDLE_DWELL_MS,
  focused: false,
  lastKeyAt: undefined,
  dirty: false,
  draft: false,
  subagents: 0,
  mounted: true,
  ...over
})

it('never waives a dialog or an unverified stale state after a long limit wait', () => {
  const bound = { limited: true, waitedMs: LIMITED_HOLD_MAX_MS }
  for (const agentState of ['idle', 'working', 'blocked'] as const) {
    const dialog = idle({ agentState, dialog: true, liveComposer: true })
    expect(switchHold(waiveHolds(dialog, bound), NOW)).toBe('agent-blocked')
  }
  for (const liveComposer of [false, undefined]) {
    const blocked = idle({ agentState: 'blocked', liveComposer })
    expect(switchHold(waiveHolds(blocked, bound), NOW)).toBe('agent-blocked')
  }
})

describe('requestSwitch', () => {
  it('runs at once on an idle pane without a pending switch', () => {
    expect(requestSwitch({ current: 'work', to: 'private', hold: null })).toEqual({ kind: 'run-now' })
  })

  it('queues instead of refusing while the agent is busy', () => {
    expect(requestSwitch({ current: 'work', to: 'private', hold: 'agent-working' })).toEqual({ kind: 'queue' })
    expect(requestSwitch({ current: 'work', to: 'private', hold: 'subagents' })).toEqual({ kind: 'queue' })
  })

  it('does nothing when the current account is picked and nothing is queued', () => {
    expect(requestSwitch({ current: 'work', to: 'work', hold: 'agent-working' })).toEqual({ kind: 'noop' })
  })

  it('treats the default profile (undefined) as an account of its own', () => {
    expect(requestSwitch({ current: undefined, to: undefined, hold: null })).toEqual({ kind: 'noop' })
    expect(requestSwitch({ current: 'work', to: undefined, hold: null })).toEqual({ kind: 'run-now' })
  })

  it('cancels a pending switch when the current account is picked again', () => {
    expect(requestSwitch({ current: 'work', to: 'work', pending: pending(), hold: 'agent-working' })).toEqual({ kind: 'cancel' })
  })

  it('replaces the target when another account is picked', () => {
    expect(requestSwitch({ current: 'work', to: 'other', pending: pending(), hold: 'agent-working' })).toEqual({ kind: 'replace' })
  })

  it('keeps a pending switch when its own target is picked again', () => {
    expect(requestSwitch({ current: 'work', to: 'private', pending: pending(), hold: 'agent-working' })).toEqual({ kind: 'noop' })
  })

  it('replaces even when the pane became idle meanwhile: the runner picks it up', () => {
    expect(requestSwitch({ current: 'work', to: 'other', pending: pending(), hold: null })).toEqual({ kind: 'replace' })
  })
})

describe('switchHold', () => {
  it('is ready on a settled idle pane', () => {
    expect(switchHold(idle(), NOW)).toBeNull()
  })

  it('holds while the agent works or waits for an answer', () => {
    expect(switchHold(idle({ agentState: 'working' }), NOW)).toBe('agent-working')
    expect(switchHold(idle({ agentState: 'blocked' }), NOW)).toBe('agent-blocked')
  })

  it('holds while subagents still run, because the respawn would kill them', () => {
    expect(switchHold(idle({ subagents: 2 }), NOW)).toBe('subagents')
  })

  it('holds for an unsent draft and for typing, which the respawn would lose', () => {
    expect(switchHold(idle({ draft: true }), NOW)).toBe('draft')
    expect(switchHold(idle({ dirty: true }), NOW)).toBe('typing')
    expect(switchHold(idle({ focused: true, lastKeyAt: NOW - 100 }), NOW)).toBe('typing')
  })

  it('holds a fresh idle until it has settled', () => {
    expect(switchHold(idle({ agentSinceMs: NOW - 200 }), NOW)).toBe('settling')
    expect(switchHold(idle({ agentSinceMs: undefined }), NOW)).toBe('settling')
  })

  it('does not hold a pane without an engine verdict, like the direct switch today', () => {
    expect(switchHold(idle({ agentState: undefined, agentSinceMs: undefined }), NOW)).toBeNull()
    expect(switchHold(idle({ agentState: 'unknown', agentSinceMs: NOW }), NOW)).toBeNull()
  })

  it('holds a ready switch while the pane is not mounted: only a mounted pane respawns on the account change', () => {
    expect(switchHold(idle({ mounted: false }), NOW)).toBe('hidden')
    expect(switchHold(idle({ mounted: false, agentState: undefined, agentSinceMs: undefined }), NOW)).toBe('hidden')
    expect(switchHold(idle({ mounted: false, agentState: 'working' }), NOW)).toBe('agent-working')
  })
})

describe('invalidates', () => {
  const pane = { agentId: 'claude-code', sessionId: 's1', accountId: 'work', generation: 3 }

  it('keeps a pending switch while the pane is unchanged', () => {
    expect(invalidates(pending(), pane)).toBeNull()
  })

  it('drops it when the pane is gone', () => {
    expect(invalidates(pending(), undefined)).toBe('closed')
  })

  it('drops it when the agent, the session or the process changed', () => {
    expect(invalidates(pending(), { ...pane, agentId: 'codex' })).toBe('agent-changed')
    expect(invalidates(pending(), { ...pane, sessionId: 's2' })).toBe('session-changed')
    expect(invalidates(pending(), { ...pane, generation: 4 })).toBe('restarted')
  })

  it('drops it once the pane is already on the target account', () => {
    expect(invalidates(pending(), { ...pane, accountId: 'private' })).toBe('done')
  })

  it('drops it when the account it was queued from was changed by another path', () => {
    expect(invalidates(pending(), { ...pane, accountId: 'third' })).toBe('account-changed')
  })
})

describe('switchLabel', () => {
  const names = (id: string | undefined): string => id ?? 'Default'

  it('names source and target and when it happens', () => {
    expect(switchLabel(pending(), names, 'agent-working')).toEqual({
      label: 'work → private',
      reason: 'Switches after this turn: the agent is still working.'
    })
  })

  it('explains each hold reason', () => {
    expect(switchLabel(pending(), names, 'agent-blocked').reason).toMatch(/waiting for your answer/)
    expect(switchLabel(pending(), names, 'subagents').reason).toMatch(/subagents/)
    expect(switchLabel(pending(), names, 'draft').reason).toMatch(/unsent text/)
    expect(switchLabel(pending(), names, 'typing').reason).toMatch(/typing/)
    expect(switchLabel(pending({ to: undefined }), names, null).label).toBe('work → Default')
  })
})

describe('holdShort', () => {
  it('names each hold, with the subagent count', () => {
    expect(holdShort('subagents', 2)).toBe('2 subagents')
    expect(holdShort('subagents', 1)).toBe('1 subagent')
    expect(holdShort('subagents', 0)).toBe('subagents')
    expect(holdShort('draft', 0)).toBe('draft in input')
    expect(holdShort('hidden', 0)).toBe('pane hidden')
    expect(holdShort('agent-working', 0)).toBe('agent working')
  })
})
