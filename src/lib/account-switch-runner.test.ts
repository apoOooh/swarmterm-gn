import { useSubagentStore } from '@/store/subagent-store'
import { runningSubagents } from './subagent-count'
import { describe, expect, it, vi } from 'vitest'
import { runSwitch, type SwitchDeps } from './account-switch-runner'
import { LIMITED_HOLD_MAX_MS, SWITCH_IDLE_DWELL_MS, type PendingSwitch, type SwitchSnapshot } from './account-switch'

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
  mounted: true,
  liveComposer: true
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

describe('pool background work', () => {
  it('only relaxes a stale detector for a proven empty countdown with a live work check', async () => {
    let interrupted = false
    const snapshot: SwitchSnapshot = { ...idle, agentState: 'working', retry: true }
    const d = deps({ snapshot: () => snapshot, interrupted: () => interrupted })
    expect(await runSwitch(pending, d)).toMatchObject({ hold: 'agent-working' })
    interrupted = true
    expect(await runSwitch(pending, d)).toMatchObject({ hold: 'agent-working' })
    d.background = async () => 'build'
    expect(await runSwitch(pending, d)).toMatchObject({ hold: 'background' })
    d.background = async () => ''
    snapshot.dialog = true
    expect(await runSwitch(pending, d)).toMatchObject({ hold: 'agent-blocked' })
    snapshot.dialog = false
    snapshot.draft = true
    expect(await runSwitch(pending, d)).toMatchObject({ hold: 'agent-working' })
    snapshot.draft = false
    expect(await runSwitch(pending, d)).toEqual({ kind: 'switched' })
    expect(d.transfer).toHaveBeenCalledOnce()
  })

  it('restarts verification if a limit arrives during a manual transfer', async () => {
    let cutoff = false
    const d = deps({ interrupted: () => cutoff, transfer: async () => { cutoff = true; return true } })
    expect(await runSwitch(pending, d)).toMatchObject({ hold: 'settling' })
    expect(d.apply).not.toHaveBeenCalled()
  })
  const pool: PendingSwitch = { ...pending, source: 'pool', poolId: 'p', queuedAt: NOW - 2 * LIMITED_HOLD_MAX_MS }

  it('protects provisional joins but leaves explicit fixed picks alone', async () => {
    const d = deps({ background: vi.fn(async () => 'build') })
    expect(await runSwitch({ ...pending, joinPoolId: 'p' }, d)).toEqual({ kind: 'held', hold: 'background', backgroundRevision: 'build' })
    expect(d.transfer).not.toHaveBeenCalled()
    expect(await runSwitch(pending, d)).toEqual({ kind: 'switched' })
    expect(d.background).toHaveBeenCalledOnce()
  })

  it.each([false, true])('waits without a timeout, even when limited=%s', async limited => {
    const d = deps({ background: async () => 'build', limited: () => limited })
    expect(await runSwitch(pool, d)).toEqual({ kind: 'held', hold: 'background', backgroundRevision: 'build' })
    expect(d.transfer).not.toHaveBeenCalled()
    d.background = async () => ''
    expect(await runSwitch(pool, d)).toEqual({ kind: 'switched' })
  })

  it('holds when process inspection fails and checks again immediately before respawn', async () => {
    const d = deps({ background: vi.fn().mockRejectedValueOnce(Error()).mockResolvedValueOnce('').mockResolvedValue('new') })
    expect(await runSwitch(pool, d)).toMatchObject({ kind: 'held', hold: 'background-unknown' })
    expect(d.transfer).not.toHaveBeenCalled()
    expect(await runSwitch(pool, d)).toMatchObject({ kind: 'held', hold: 'background' })
    expect(d.apply).not.toHaveBeenCalled()
  })

  it('checks for new work before publishing the session', async () => {
    const d = deps({
      background: vi.fn().mockResolvedValueOnce('').mockResolvedValue('new'),
      transfer: async (_agent, _session, _from, _to, _profiles, _cwd, guard) => {
        expect(await guard?.checkBackground?.()).toBe(false)
        throw new Error('transfer revoked')
      }
    })
    expect(await runSwitch(pool, d)).toMatchObject({ kind: 'held', hold: 'background' })
    expect(d.apply).not.toHaveBeenCalled()
  })

  it('accepts one manual override only for the confirmed work and never over a draft', async () => {
    let active = true
    const accepted = { ...pool, backgroundRevision: 'job', backgroundApproval: () => active }
    const d = deps({ background: async () => 'job' })
    expect(await runSwitch(accepted, d)).toEqual({ kind: 'switched' })
    active = false
    expect(await runSwitch(accepted, d)).toMatchObject({ kind: 'held', hold: 'background' })
    active = true
    d.background = async () => 'replacement'
    expect(await runSwitch(accepted, d)).toMatchObject({ kind: 'held', hold: 'background' })
    d.snapshot = () => ({ ...idle, draft: true })
    expect(await runSwitch(accepted, d)).toEqual({ kind: 'held', hold: 'draft' })
    expect(d.apply).toHaveBeenCalledTimes(1)
  })

  it('revalidates the pane after every inspection', async () => {
    let current = true
    const d = deps({ current: () => current, background: async () => { current = false; return '' } })
    expect(await runSwitch(pool, d)).toEqual({ kind: 'stale' })
    expect(d.transfer).not.toHaveBeenCalled()
  })
})

describe('runSwitch', () => {
  it.each(['cancel', 'edit', 'removed'] as const)('revokes publication after staging on %s', async why => {
    let staged = false
    const d = deps({
      current: () => !staged || why !== 'cancel',
      targetOk: () => !staged || why !== 'removed',
      revision: () => staged && why === 'edit' ? 2 : 1,
      transfer: async (_agent, _session, _from, _to, _profiles, _cwd, guard) => {
        staged = true
        expect(guard?.canCommit()).toBe(false)
        throw new Error('transfer revoked')
      }
    })
    const result = await runSwitch({ ...pending, source: 'pool', poolId: 'p' }, d)
    expect(result.kind).toBe(why === 'cancel' ? 'stale' : why === 'edit' ? 'held' : 'dropped')
    expect(d.apply).not.toHaveBeenCalled()
  })

  it('copies the session, then rebinds the pane once it is truly done', async () => {
    const d = deps()
    expect(await runSwitch(pending, d)).toEqual({ kind: 'switched' })
    expect(d.transfer).toHaveBeenCalledWith('claude-code', 's1', 'work', 'private', undefined, undefined, expect.objectContaining({ canCommit: expect.any(Function), joining: false }))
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

  it('refuses to start fresh if the promised transcript was not copied', async () => {
    const d = deps({ transfer: vi.fn(async () => false) })
    for (const source of ['user', 'pool'] as const) {
      expect(await runSwitch({ ...pending, source }, d)).toMatchObject({ kind: 'failed' })
    }
    expect(d.apply).not.toHaveBeenCalled()
  })

  it('starts fresh without a transcript only when the session had no turn', async () => {
    const d = deps({ transfer: vi.fn(async () => false), unused: () => true })
    for (const source of ['user', 'pool'] as const) {
      expect(await runSwitch({ ...pending, source }, d)).toEqual({ kind: 'switched', fresh: true })
    }
    expect(d.apply).toHaveBeenLastCalledWith(expect.anything(), false)
    // A first prompt during the lookup is a turn: hold, never restart over it.
    let revision = 1
    const raced = deps({ transfer: vi.fn(async () => { revision++; return false }), unused: () => true, revision: () => revision })
    expect(await runSwitch(pending, raced)).toEqual({ kind: 'held', hold: 'settling' })
    expect(raced.apply).not.toHaveBeenCalled()
  })

  it('re-copies if a complete turn started and finished while transferring', async () => {
    let revision = 1
    const d = deps({ revision: () => revision, transfer: vi.fn(async () => { ++revision; return true }) })
    expect(await runSwitch(pending, d)).toEqual({ kind: 'held', hold: 'settling' })
    expect(d.apply).not.toHaveBeenCalled()
  })

  it('checks a provisional join again after copying, even when requested by a user', async () => {
    let valid = true
    const d = deps({ targetOk: () => valid, transfer: async () => { valid = false; return true } })
    expect(await runSwitch({ ...pending, joinPoolId: 'p' }, d)).toEqual({ kind: 'dropped', reason: 'target-unavailable' })
    expect(d.apply).not.toHaveBeenCalled()
  })

  it('an explicit subagent override does not discard a new draft', async () => {
    let draft = false
    const d = deps({ snapshot: () => ({ ...idle, subagents: 2, draft }), transfer: async () => { draft = true; return true } })
    const force = { hold: 'subagents' as const, valid: () => true }
    expect(await runSwitch({ ...pending, force }, d)).toEqual({ kind: 'held', hold: 'draft' })
    expect(d.apply).not.toHaveBeenCalled()
  })

  it('a stale draft override cannot authorize a newer draft', async () => {
    let valid = true
    const d = deps({ snapshot: () => ({ ...idle, draft: true }), transfer: async () => { valid = false; return true } })
    const force = { hold: 'draft' as const, valid: () => valid }
    expect(await runSwitch({ ...pending, force }, d)).toEqual({ kind: 'held', hold: 'draft' })
    expect(d.apply).not.toHaveBeenCalled()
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
    expect(await runSwitch({ ...pending, force: { hold: 'draft', valid: () => true } }, deps({ snapshot: () => ({ ...idle, draft: true }) }))).toEqual({ kind: 'switched' })
    const busy = deps({ snapshot: () => ({ ...idle, subagents: 1 }) })
    expect(await runSwitch(pending, busy)).toEqual({ kind: 'held', hold: 'subagents' })
    const forced = deps({ snapshot: () => ({ ...idle, subagents: 1 }) })
    const force = { hold: 'subagents' as const, valid: () => true }
    expect(await runSwitch({ ...pending, force }, forced)).toEqual({ kind: 'switched' })
    const working = deps({ snapshot: () => ({ ...idle, subagents: 1, agentState: 'working' }) })
    expect(await runSwitch({ ...pending, force }, working)).toEqual({ kind: 'held', hold: 'agent-working' })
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

describe('hard-limit pool switch (incident 2026-12-16)', () => {
  // Two background subagents started; the limit killed them, no SubagentStop came.
  const poolSwitch: PendingSwitch = { ...pending, source: 'pool', queuedAt: NOW - 60_000 }
  const orphaned: SwitchSnapshot = { ...idle, subagents: 2 }

  it('reproduces the stuck wait: without the limit waiver the dead subagents hold it', async () => {
    const d = deps({ snapshot: () => orphaned })
    expect(await runSwitch(poolSwitch, d)).toEqual({ kind: 'held', hold: 'subagents' })
  })

  it('counts the subagents of a limited account as zero', async () => {
    const d = deps({ snapshot: () => orphaned, limited: () => true })
    expect(await runSwitch(poolSwitch, d)).toEqual({ kind: 'switched' })
  })

  it('never applies the limit waiver to a user pick', async () => {
    const d = deps({ snapshot: () => orphaned, limited: () => true })
    expect(await runSwitch(pending, d)).toEqual({ kind: 'held', hold: 'subagents' })
  })

  it('a draft keeps holding a limited switch inside and past the bound (never lose the text)', async () => {
    const draft = { ...idle, draft: true }
    const inBound = { ...poolSwitch, queuedAt: NOW - LIMITED_HOLD_MAX_MS + 1 }
    expect(await runSwitch(inBound, deps({ snapshot: () => draft, limited: () => true }))).toEqual({ kind: 'held', hold: 'draft' })
    const past = { ...poolSwitch, queuedAt: NOW - 10 * LIMITED_HOLD_MAX_MS }
    expect(await runSwitch(past, deps({ snapshot: () => draft, limited: () => true }))).toEqual({ kind: 'held', hold: 'draft' })
  })

  it('past the bound a stale dirty flag without recent keys no longer holds', async () => {
    const past = { ...poolSwitch, queuedAt: NOW - LIMITED_HOLD_MAX_MS }
    expect(await runSwitch(past, deps({ snapshot: () => ({ ...idle, dirty: true }), limited: () => true }))).toEqual({ kind: 'switched' })
  })

  it('reports the bound only when it released a hold', async () => {
    const past = { ...poolSwitch, queuedAt: NOW - LIMITED_HOLD_MAX_MS }
    const boundWaived = vi.fn()
    await runSwitch(past, deps({ snapshot: () => ({ ...idle, agentState: 'working', agentSinceMs: NOW }), limited: () => true, boundWaived }))
    expect(boundWaived).toHaveBeenCalledWith(past, 'agent-working')
    boundWaived.mockClear()
    await runSwitch(past, deps({ snapshot: () => ({ ...idle, draft: true }), limited: () => true, boundWaived }))
    await runSwitch(past, deps({ snapshot: () => idle, limited: () => true, boundWaived }))
    await runSwitch({ ...poolSwitch, queuedAt: NOW - LIMITED_HOLD_MAX_MS + 1 }, deps({ snapshot: () => ({ ...idle, agentState: 'working' }), limited: () => true, boundWaived }))
    await runSwitch(past, deps({ snapshot: () => ({ ...idle, agentState: 'working' }), limited: () => false, boundWaived }))
    expect(boundWaived).not.toHaveBeenCalled()
  })

  it('past the bound a stale working/blocked state no longer holds, active typing and a hidden pane still do', async () => {
    const past = { ...poolSwitch, queuedAt: NOW - LIMITED_HOLD_MAX_MS }
    const limited = () => true
    expect(await runSwitch(past, deps({ snapshot: () => ({ ...idle, agentState: 'working', agentSinceMs: NOW }), limited }))).toEqual({ kind: 'switched' })
    expect(await runSwitch(past, deps({ snapshot: () => ({ ...idle, agentState: 'blocked' }), limited }))).toEqual({ kind: 'switched' })
    expect(await runSwitch(past, deps({ snapshot: () => ({ ...idle, focused: true, lastKeyAt: NOW - 100 }), limited }))).toEqual({ kind: 'held', hold: 'typing' })
    expect(await runSwitch(past, deps({ snapshot: () => ({ ...idle, mounted: false }), limited }))).toEqual({ kind: 'held', hold: 'hidden' })
    expect(await runSwitch(past, deps({ snapshot: () => ({ ...idle, draft: true }), limited }))).toEqual({ kind: 'held', hold: 'draft' })
  })

  it('a non-limited pool switch keeps every hold past the bound', async () => {
    const past = { ...poolSwitch, queuedAt: NOW - 10 * LIMITED_HOLD_MAX_MS }
    expect(await runSwitch(past, deps({ snapshot: () => ({ ...idle, draft: true }), limited: () => false }))).toEqual({ kind: 'held', hold: 'draft' })
    expect(await runSwitch(past, deps({ snapshot: () => ({ ...idle, agentState: 'working', agentSinceMs: NOW }), limited: () => false }))).toEqual({ kind: 'held', hold: 'agent-working' })
    expect(await runSwitch(past, deps({ snapshot: () => ({ ...idle, agentState: 'blocked' }), limited: () => false }))).toEqual({ kind: 'held', hold: 'agent-blocked' })
    expect(await runSwitch(past, deps({ snapshot: () => ({ ...idle, dirty: true }), limited: () => false }))).toEqual({ kind: 'held', hold: 'typing' })
  })
})

it('pane accounts preserve the conversation when a remote transfer finds no transcript', async () => {
  const d = deps({ transfer: vi.fn(async () => false) })
  const remote = { authorized: () => true, profiles: { from: 'a', to: 'b' } }
  expect(await runSwitch({ ...pending, remote }, d)).toMatchObject({ kind: 'failed' })
  expect(d.transfer).toHaveBeenCalledWith('claude-code', 's1', 'work', 'private', remote.profiles, undefined, expect.objectContaining({ canCommit: expect.any(Function), joining: false }))
  expect(d.apply).not.toHaveBeenCalled()
})

it('pane accounts drop stale remote picks before transfer and again before rebinding', async () => {
  const d = deps()
  let valid = false
  const p = { ...pending, remote: { authorized: () => valid, profiles: { from: 'a', to: 'b' } } }
  expect(await runSwitch(p, d)).toEqual({ kind: 'dropped', reason: 'remote-authorization-lost' })
  expect(d.transfer).not.toHaveBeenCalled()
  valid = true
  d.transfer = async () => { valid = false; return true }
  expect(await runSwitch(p, d)).toEqual({ kind: 'dropped', reason: 'remote-authorization-lost' })
  valid = true
  d.transfer = async (_agent, _session, _from, _to, _profiles, _cwd, guard) => {
    valid = false
    expect(guard!.canCommit()).toBe(false)
    throw Error('revoked')
  }
  expect(await runSwitch(p, d)).toEqual({ kind: 'dropped', reason: 'remote-authorization-lost' })
  expect(d.apply).not.toHaveBeenCalled()
})

describe('manual switch after a Claude subscription failure', () => {
  it('releases the three stale agents for this generation only and respects a fresh start', async () => {
    const store = useSubagentStore.getState()
    const tid = pending.terminalId
    const generation = pending.generation!
    for (let n = 0; n < 3; n++) store.note(tid, { generation, edge: 'start' }, NOW - 100)
    const count = () => runningSubagents(useSubagentStore.getState().byId[tid], generation, NOW)
    const d = deps({ snapshot: () => ({ ...idle, subagents: count() }) })
    expect(count()).toBe(3)
    store.noteLimit(tid, generation - 1, NOW)
    store.noteLimit(tid, generation, NOW - 200)
    expect(await runSwitch(pending, d)).toEqual({ kind: 'held', hold: 'subagents' })
    store.noteLimit(tid, generation, NOW)
    expect(count()).toBe(0)
    expect(await runSwitch(pending, d)).toEqual({ kind: 'switched' })
    store.note(tid, { generation, edge: 'stop' }, NOW)
    expect(count()).toBe(0)
    store.note(tid, { generation, edge: 'start' }, NOW)
    store.note(tid, { generation, edge: 'stop' }, NOW)
    expect(await runSwitch(pending, d)).toEqual({ kind: 'held', hold: 'subagents' })
  })

  it('confirms one hold only and still stops for typing, turns, drafts and new work', async () => {
    const pick = (allowHold: 'draft' | 'subagents') => ({ ...pending, remote: {
      allowHold, authorized: () => true, profiles: { from: 'a', to: 'b' },
    } })
    for (const allow of ['draft', 'subagents'] as const) {
      const confirmed = pick(allow)
      const held = { ...idle, draft: allow === 'draft', subagents: allow === 'draft' ? 0 : 3 }
      expect(await runSwitch(confirmed, deps({ snapshot: () => held }))).toEqual({ kind: 'switched' })
      for (const more of [{ dirty: true }, { mounted: false }, { focused: true, lastKeyAt: NOW },
        { agentState: 'working' }, { agentState: 'blocked' }, { subagents: 1, draft: true }] as const) {
        let checked = false
        const d = deps({ snapshot: () => {
          if (checked) return { ...held, ...more }
          checked = true
          return held
        } })
        expect(await runSwitch(confirmed, d)).toMatchObject({ kind: 'held' })
        expect(d.apply).not.toHaveBeenCalled()
      }
    }
  })
})
