import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { collectLeaves, updateLeaf, type LeafNode } from '@/lib/layout-tree'
import { heldScreen, remoteInput } from '@/lib/remote-input'
import { poolWaitKey, readPoolWaits, savePoolWait } from '@/lib/pool-wait-storage'
import type { HandoffDeliveryCallbacks, HandoffDeliveryOptions } from '@/lib/handoff-delivery'
import { RESET_GRACE_MS } from '@/lib/pool-wait'
import { useAppStore } from '@/store/app-store'
import { useAccountPoolStore } from '@/store/account-pool-store'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useNotificationPrefStore } from '@/store/notification-pref-store'
import { usePoolRotationStore } from '@/store/pool-rotation-store'
import { usePendingSwitchStore } from '@/store/pending-switch-store'
import { useSubagentStore } from '@/store/subagent-store'
import * as terminal from '@/tauri/terminal'
import { confirmRemoteSwitch, switchNowForced } from './account-switch-runtime'
import type { AccountPool } from '@/tauri/accounts'
import type { AgentSessionEvent } from '@/tauri/sessions'
import type { AgentLimitEvent } from '@/tauri/agent-state'
import { requestAccountSwitch, requestPoolSwitch, tickAccountSwitches, useAccountSwitchScheduler } from './account-switch-runtime'
import { startPoolRotationRuntime, tickPoolRotations } from './pool-rotation-runtime'
import { startPoolWaitRuntime } from './pool-wait-runtime'
import { useAccountUsageStore } from '@/store/account-usage-store'
import { NOTICE_FALLBACK_MS } from '@/lib/pool-switch'
import { noteSessionReported, noteSessionTurn } from '@/lib/session-turns'

// Real app, queue, rotation, account and detector stores. No terminal, live
// account or IPC. Keep the two event feeds independent to exercise late edges.
const io = vi.hoisted(() => ({
  transfer: vi.fn(async (..._args: unknown[]) => true),
  deliver: vi.fn((..._args: unknown[]) => vi.fn()),
  notify: vi.fn(),
  log: vi.fn(),
  refresh: vi.fn(async () => {}),
  setBlock: vi.fn(async () => {}),
  session: new Set<(e: AgentSessionEvent) => void>(),
  limit: new Set<(e: AgentLimitEvent) => void>(),
  spawn: 'old', generation: 1, account: 'a', status: 'running',
  screen: '', draft: false, dialog: false, copying: false as boolean | undefined,
  write: vi.fn(async (_id: string, _spawn: string, _key: string) => {}),
  copied: undefined as ((t: string, spawn: string, from: string, to: string) => void) | undefined
}))
// Most rotation tests skip the CLI's dialog grace period. The full handoff
// uses the real observer, timer and input checks across both generations.
vi.mock('./account-switch-runtime', async original => {
  const runtime = await original<typeof import('./account-switch-runtime')>()
  return {
    ...runtime,
    sessionCopyPending: (id: string, at: number) => io.copying ?? runtime.sessionCopyPending(id, at),
    setSessionCopyObserver: (fn: typeof io.copied) => {
      io.copied = fn
      runtime.setSessionCopyObserver(fn)
    }
  }
})
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useEffect: (mount: () => () => void) => stops.push(mount())
}))
vi.mock('@/tauri/terminal', () => ({ writeTerminalChecked: io.write, isTerminalAgentAlive: async () => true, terminalBackgroundWork: async () => '' }))

function view() {
  const rows = io.screen.split('\n')
  return { rows, cursor: 1, cols: 60, plain: (i: number) => rows[i] }
}

vi.mock('@/lib/terminal-registry', () => ({
  getTerminalSpawnId: () => io.spawn,
  getTerminalGeneration: () => io.generation,
  getTerminalStatus: () => ({ kind: io.status }),
  getTerminalAccountId: () => io.account,
  getTerminalAgentId: () => 'claude-code',
  isTerminalMounted: () => true,
  getKeyEventCount: () => 0,
  paneHasPromptDraft: () => io.draft,
  readScreenText: () => io.screen,
  getRemoteInput: () => io.screen ? remoteInput('claude-code', view()) : { input: 'message', composer: { empty: !io.draft } },
  getRemoteScreen: () => io.dialog ? { requestedAt: 123 } : { held: heldScreen('claude-code', view()) }
}))
vi.mock('@/tauri/sessions', () => ({
  onAgentSession: async (cb: (e: AgentSessionEvent) => void) => {
    io.session.add(cb)
    return () => io.session.delete(cb)
  },
  transferAgentSession: io.transfer,
  matchesClaudeRecipient: async (account: string, recipient: string, identity: string) =>
    account === 'b' && [ "person@example.test (person@example.test's Organization)", 'person@example.test' ].includes(recipient) && identity === 'b'.repeat(64)
}))
vi.mock('@/tauri/agent-state', () => ({
  onAgentSubagent: async () => () => {},
  onAgentHook: async () => () => {},
  onAgentLimit: async (cb: (e: AgentLimitEvent) => void) => {
    io.limit.add(cb)
    return () => io.limit.delete(cb)
  }
}))
vi.mock('@/tauri/diagnostics', () => ({ poolLog: io.log }))
vi.mock('@/lib/handoff-delivery', () => ({ deliverHandoffBrief: io.deliver }))
vi.mock('@/store/notification-center-store', () => ({
  useNotificationCenterStore: { getState: () => ({ add: io.notify }) }
}))

const NOW = 1_800_000_000_000
const pool: AccountPool = { id: 'p', name: 'Work', provider: 'claude-code', members: ['a', 'b'], threshold: 90, whenExhausted: 'resume' }
const rotations = () => usePoolRotationStore.getState()
const leaf = () => collectLeaves(useAppStore.getState().workspaces[0].layout)[0]
const id = () => leaf().terminalId
const current = () => rotations().get(id())
const pending = () => usePendingSwitchStore.getState().byId[id()]
const saved = () => readPoolWaits(window.localStorage, Date.now())
const savedWait = () => saved()[poolWaitKey({
  workspaceId: useAppStore.getState().workspaces[0].savedId,
  paneOwner: leaf().uploadOwner ?? leaf().id, sessionId: 's'
})]
const delivery = (i = 0) => ({
  options: io.deliver.mock.calls[i][5] as HandoffDeliveryOptions,
  callbacks: io.deliver.mock.calls[i][3] as HandoffDeliveryCallbacks,
  cancel: io.deliver.mock.results[i].value
})
const update = (patch: Partial<LeafNode>) => useAppStore.setState(s => ({
  workspaces: s.workspaces.map(w => ({ ...w, layout: updateLeaf(w.layout, leaf().id, patch) }))
}))
const agent = (state: 'idle' | 'working' | 'blocked', at = Date.now()) =>
  useAgentStateStore.getState().publish(id(), state, { paneWatched: false, nowMs: at })
const session = (sessionId = 's', spawnId = io.spawn) => io.session.forEach(cb =>
  cb({ terminalId: id(), agentId: 'claude-code', spawnId, sessionId, atMs: Date.now() }))
const loginA = 'a'.repeat(64)
const limit = (sessionId = 's', spawnId = io.spawn) => io.limit.forEach(cb =>
  cb({ terminalId: id(), spawnId, sessionId, atMs: Date.now(), window: 'five-hour',
    identity: useAgentAccountsStore.getState().statuses['claude-code:a']?.identity ?? loginA }))
const flush = () => vi.advanceTimersByTimeAsync(0)
const wake = async () => {
  window.dispatchEvent(new Event('focus'))
  await flush()
}
const stops: (() => void)[] = []
function start() {
  // TerminalPane respawns in a sync-lane effect: a microtask after the leaf
  // changed account the old detector is reset and the new process is up.
  const respawn = useAppStore.subscribe((cur, prev) => {
    if (cur.workspaces === prev.workspaces || !cur.workspaces.length || !prev.workspaces.length) return
    const to = leaf().accountId
    if (to === io.account || collectLeaves(prev.workspaces[0].layout)[0].accountId === to) return
    queueMicrotask(() => {
      Object.assign(io, { account: to, generation: io.generation + 1, spawn: 'new' })
      useAgentStateStore.getState().publish(id(), 'unknown', { paneWatched: false, nowMs: Date.now() })
    })
  })
  stops.push(startPoolRotationRuntime(), startPoolWaitRuntime(), respawn)
}
function stop() {
  while (stops.length) stops.pop()!()
}
function restoreWait() {
  savePoolWait(window.localStorage, {
    sessionId: 's', poolId: 'p', fromAccount: 'a', waitingSince: NOW - 120_000,
    hardLimit: true, resumeAt: NOW - 100, mode: 'resume'
  }, NOW)
  start()
  session()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  vi.clearAllMocks()
  io.write.mockReset()
  Object.assign(io, { spawn: 'old', generation: 1, account: 'a', status: 'running', screen: '', draft: false, dialog: false, copying: false })
  const data = new Map<string, string>([['swarmterm.resumeAfterSwitch', 'ask']])
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    setInterval, clearInterval,
    localStorage: { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v) }
  }))
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hasFocus: () => false }))
  useNotificationPrefStore.setState(s => ({ prefs: { ...s.prefs, sound: false, system: false } }))
  usePoolRotationStore.setState({ byId: {}, handlers: {} })
  usePendingSwitchStore.setState({ byId: {}, hold: {}, error: {}, recovery: {} })
  useAgentStateStore.setState({ byId: {} })
  useAccountUsageStore.setState({ byAccount: {} })
  // A changed identity requests an inventory reread. Keep this runtime
  // fixture on its in-memory inventory instead of invoking a live command.
  useAccountPoolStore.setState({ refresh: async () => {} })
  useAgentAccountsStore.setState({ error: null, statuses: { 'claude-code:a': { state: 'connected', identity: loginA } }, accounts: ['a', 'b', 'c'].map(key =>
    ({ id: key, name: key, configDir: 'C:/' + key, agentId: 'claude-code' as const })) })
  useAccountPoolStore.setState({ pools: [pool], loaded: true, error: null, blocks: {},
    refreshPoolStatuses: io.refresh, setBlock: io.setBlock })
  useAppStore.setState({ workspaces: [] })
  useAppStore.getState().createWorkspace({ cwd: 'C:/work', terminalCount: 1, agentIds: ['claude-code'] })
  update({ accountId: 'a', poolId: 'p', sessionId: 's' })
  rotations().ensure(id(), 'p', 'a')
  agent('idle', NOW - 5_000)
})
afterEach(async () => {
  stop()
  await flush()
  io.session.clear()
  io.limit.clear()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('pool switch runtime', () => {
  it('leaves an unproven pane alone without suppressing its rotation', () => {
    start()
    update({ unverifiedSession: true, sessionId: undefined })
    rotations().switchNow(id(), 'b')
    limit()
    expect(current()).toMatchObject({ phase: 'idle' })
    expect(current()?.suppressedFor).toBeUndefined()
    expect(pending()).toBeUndefined()
    expect(io.notify).not.toHaveBeenCalled()
    update({ unverifiedSession: undefined, sessionId: 's' })
    rotations().switchNow(id(), 'b')
    expect(pending()).toMatchObject({ source: 'pool', to: 'b' })
  })

  it.each([undefined, 's'])('never restarts or copies an unverified reattached conversation (%s)', async sessionId => {
    update({ unverifiedSession: true, sessionId })
    expect(requestPoolSwitch(id(), 'b')).toBe(false)
    requestAccountSwitch(id(), 'b')
    await flush()
    expect(pending()).toBeUndefined()
    expect(leaf().accountId).toBe('a')
    expect(io.transfer).not.toHaveBeenCalled()
    expect(io.notify).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringContaining('current conversation') }))
  })
  it('queues a busy Switch now, then refuses a removed member before copying', async () => {
    start()
    agent('working')
    rotations().switchNow(id(), 'b')
    await flush()
    expect(pending()?.to).toBe('b')
    useAccountPoolStore.setState({ pools: [{ ...pool, members: ['a'] }] })
    agent('idle')
    vi.setSystemTime(NOW + 5_000)
    tickAccountSwitches()
    await flush()
    expect(io.transfer).not.toHaveBeenCalled()
    expect(leaf().accountId).toBe('a')
  })

  it('rejects a stale confirmed target before queueing', () => {
    start()
    rotations().switchNow(id(), 'c')
    expect(pending()).toBeUndefined()
    expect(io.notify).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringContaining('destination changed') }))
  })

  it('rejects a member removed while the copy is running', async () => {
    start()
    io.transfer.mockImplementationOnce(async () => {
      useAccountPoolStore.setState({ pools: [{ ...pool, members: ['a'] }] })
      return true
    })
    rotations().switchNow(id(), 'b')
    await flush()
    expect(io.transfer.mock.calls[0].slice(0, 7)).toEqual(['claude-code', 's', 'a', 'b', { from: 'C:/a', to: 'C:/b' }, 'C:/work',
      expect.objectContaining({ poolId: 'p', joining: false })])
    expect(leaf().accountId).toBe('a')
  })

  it('does not publish to a removed recipient recreated under another profile', async () => {
    start()
    let permitted = true
    io.transfer.mockImplementationOnce(async (...args) => {
      const { accounts } = useAgentAccountsStore.getState()
      useAgentAccountsStore.setState({ accounts: accounts.filter(a => a.id !== 'b') })
      useAgentAccountsStore.setState({ accounts: accounts.map(a => a.id === 'b' ? { ...a, configDir: 'C:/other' } : a) })
      permitted = (args[6] as { canCommit: () => boolean }).canCommit()
      return permitted
    })
    rotations().switchNow(id(), 'b')
    await flush()
    expect(permitted).toBe(false)
    expect(leaf().accountId).toBe('a')
  })

  it('does not redirect a confirmed manual destination to another available member', async () => {
    start()
    useAccountPoolStore.setState({ pools: [{ ...pool, members: ['a', 'b', 'c'] }] })
    io.draft = true
    rotations().switchNow(id(), 'b')
    await flush()
    useAccountPoolStore.setState({ pools: [{ ...pool, members: ['a', 'c'] }] })
    io.draft = false
    tickAccountSwitches()
    await flush()
    expect(io.transfer).not.toHaveBeenCalled()
    expect(current()?.phase).toBe('idle')
  })

  it('revokes an in-flight copy on pause and rechecks the target on resume', async () => {
    start()
    io.transfer.mockImplementationOnce(async () => {
      rotations().setPaused(id(), true)
      return true
    })
    rotations().switchNow(id(), 'b')
    await flush()
    expect(leaf().accountId).toBe('a')
    expect(current()).toMatchObject({ paused: true, phase: 'waiting-idle' })
    rotations().setPaused(id(), false)
    tickPoolRotations()
    await flush()
    expect(io.transfer).toHaveBeenCalledTimes(2)
    expect(leaf().accountId).toBe('b')
  })

  it('does not continue a join after leave or keep the provisional membership after a failed transfer', async () => {
    start()
    useAccountPoolStore.setState({ pools: [{ ...pool, members: ['b'] }] })
    io.transfer.mockImplementationOnce(async () => {
      useAppStore.getState().setPanePool(leaf().id, undefined)
      return true
    })
    requestAccountSwitch(id(), 'b', undefined, 'p')
    await flush()
    expect(leaf()).toMatchObject({ accountId: 'a', poolId: undefined })
    useAppStore.getState().setPanePool(leaf().id, 'p')
    io.transfer.mockResolvedValueOnce(false)
    requestAccountSwitch(id(), 'b', undefined, 'p')
    await flush()
    expect(leaf()).toMatchObject({ accountId: 'a', poolId: undefined })
    expect(usePendingSwitchStore.getState().error[id()]).toContain('unavailable')
  })

  it('never sends a stale limit or stale login event to a replacement process', async () => {
    start()
    io.limit.forEach(cb => cb({ terminalId: id(), spawnId: 'old', sessionId: 's',
      window: 'five-hour', identity: loginA, atMs: NOW - 6 * 3_600_000 }))
    limit('wrong')
    limit('s', 'old-event')
    io.status = 'connecting'
    limit()
    io.status = 'running'
    io.account = 'c'
    limit()
    expect(io.setBlock).not.toHaveBeenCalled()
    io.account = 'a'
    limit()
    await flush()
    expect(current()?.phase).toBe('switching')
    expect(io.notify).not.toHaveBeenCalled()
    Object.assign(io, { account: 'b', generation: 2, spawn: 'new' })
    session('wrong')
    session('s', 'old')
    await flush()
    expect(io.deliver).not.toHaveBeenCalled()
    expect(io.notify).not.toHaveBeenCalled()
    session()
    agent('idle', NOW + 100)
    await flush()
    expect(io.deliver).toHaveBeenCalledOnce()
    const { valid } = io.deliver.mock.calls[0][5] as { valid: () => boolean }
    expect(valid()).toBe(true)
    useAccountPoolStore.setState({ blocks: { b: NOW + 60_000 } })
    expect(valid()).toBe(false)
    useAccountPoolStore.setState({ blocks: {} })
    update({ sessionId: 'other' })
    expect(valid()).toBe(false)
  })

  it('holds a valid startup limit until the account and pool inventory are ready', async () => {
    useAccountPoolStore.setState({ loaded: false, pools: [] })
    start()
    limit()
    expect(io.setBlock).not.toHaveBeenCalled()
    useAccountPoolStore.setState({ loaded: true, pools: [pool] })
    await vi.advanceTimersByTimeAsync(5000)
    expect(io.setBlock).toHaveBeenCalledWith('a', NOW + 5 * 3_600_000, loginA)
    expect(io.setBlock).toHaveBeenCalledOnce()
  })

  it('waits for the pooled login before blocking, even after inventory loads', async () => {
    start()
    useAgentAccountsStore.setState({ statuses: {} })
    limit()
    await vi.advanceTimersByTimeAsync(5000)
    expect(io.setBlock).not.toHaveBeenCalled()
    useAgentAccountsStore.setState({ statuses: { 'claude-code:a': { state: 'connected', identity: loginA } } })
    await vi.advanceTimersByTimeAsync(5000)
    expect(io.setBlock).toHaveBeenCalledOnce()
  })

  it.each(['current', 'stale', 'respawn', 'new-session'])('rechecks a mismatched limit after login refresh (%s)', async scenario => {
    start()
    const next = 'c'.repeat(64)
    // A's old seven-day block must not suppress C's shorter five-hour write
    // while the authoritative list is still outstanding.
    useAccountPoolStore.setState({ blocks: { a: NOW + 7 * 86_400_000 } })
    const refresh = vi.spyOn(useAgentAccountsStore.getState(), 'refreshStatus').mockImplementation(async () => {
      await Promise.resolve()
      const status = { state: 'connected' as const, identity: scenario === 'stale' ? loginA : next }
      useAgentAccountsStore.setState({ statuses: { 'claude-code:a': status } })
      return status
    })
    try {
      io.limit.forEach(cb => cb({ terminalId: id(), spawnId: io.spawn, sessionId: 's',
        atMs: NOW, identity: next, window: 'five-hour' }))
      expect(io.setBlock).not.toHaveBeenCalled()
      if (scenario === 'respawn') io.spawn = 'new'
      if (scenario === 'new-session') update({ sessionId: 'other' })
      await flush()
      expect(refresh).toHaveBeenCalledWith('claude-code', 'a', false)
      if (scenario === 'current') expect(io.setBlock).toHaveBeenCalledWith('a', NOW + 5 * 3_600_000, next)
      else expect(io.setBlock).not.toHaveBeenCalled()
    } finally { refresh.mockRestore() }
  })

  it('drops a deferred limit after a same-spawn login change', async () => {
    start()
    useAccountPoolStore.setState({ loaded: false })
    limit()
    useAgentAccountsStore.setState({ statuses: { 'claude-code:a': { state: 'connected', identity: 'c'.repeat(64) } } })
    useAccountPoolStore.setState({ loaded: true })
    await vi.advanceTimersByTimeAsync(5000)
    expect(io.setBlock).not.toHaveBeenCalled()
    expect(io.transfer).not.toHaveBeenCalled()
  })

  it('consumes the pending hard-limit prompt when the source works through a queued move', async () => {
    start()
    io.draft = true
    limit()
    await flush()
    expect(current()?.phase).toBe('waiting-idle')
    agent('working', NOW + 100)
    agent('idle', NOW + 200)
    expect(current()?.continued).toBe(true)
    io.draft = false
    await vi.advanceTimersByTimeAsync(5000)
    Object.assign(io, { account: 'b', generation: 2, spawn: 'new' })
    session()
    await flush()
    expect(io.deliver).not.toHaveBeenCalled()
  })

  it('does not continue twice when the new process starts work first', async () => {
    start()
    limit()
    await flush()
    Object.assign(io, { account: 'b', generation: 2, spawn: 'new' })
    agent('working')
    session()
    agent('idle', NOW + 100)
    await flush()
    expect(current()?.phase).toBe('idle')
    expect(io.deliver).not.toHaveBeenCalled()
  })

  const events = () => io.log.mock.calls.map(c => c[1])
  const titles = () => io.notify.mock.calls.map(c => c[0].title as string)
  /** A cycle whose notice waits in `preparing` since `ageMs`. */
  function preparing(ageMs: number) {
    const resetsAt = NOW / 1000 + 3600
    useAccountUsageStore.setState({ byAccount: { 'claude-code:a': { at: NOW, identity: loginA, fiveHour: { pct: 95, resetsAt } } } })
    rotations().setPhase(id(), 'preparing', { trigger: 'threshold', cycleKey: `a|five-hour|${resetsAt}`,
      reason: { window: 'five-hour', pct: 95, threshold: 90, resetsAt },
      sessionId: 's', spawnId: 'old', fromAccount: 'a', handoffDir: 'C:/handoffs/s' }, NOW - ageMs)
  }

  it.each(['before queue', 'while held', 'during copy'])('checks the source reset guard %s', async stage => {
    start()
    preparing(NOTICE_FALLBACK_MS + 1)
    const boundary = NOW + 40 * 60_000
    if (stage === 'before queue') vi.setSystemTime(boundary)
    if (stage === 'during copy') io.transfer.mockImplementationOnce(async () => { vi.setSystemTime(boundary); return true })
    io.draft = stage === 'while held'
    tickPoolRotations()
    await flush()
    if (stage === 'while held') {
      vi.setSystemTime(boundary)
      tickPoolRotations()
    }
    if (stage === 'before queue') expect(events()).not.toContain('queued')
    else {
      const reason = { trigger: 'threshold', window: 'five-hour', pct: 95, threshold: 90 }
      expect(io.log).toHaveBeenCalledWith(id(), 'queued', expect.objectContaining({ ...reason, minutesUntilReset: 60 }))
      expect(io.log).toHaveBeenCalledWith(id(), 'dropped', { ...reason, minutesUntilReset: 20, reason: 'source-reset' })
    }
    expect(io.transfer).toHaveBeenCalledTimes(stage === 'during copy' ? 1 : 0)
    expect(pending()).toBeUndefined()
    expect(current()?.phase).toBe('idle')
    expect(leaf().accountId).toBe('a')
  })

  it.each(['stay', 'restart', 'weekly high', 'already working', 'weekly later'])('guards an imminent hard limit with a free target (%s)', async mode => {
    const reset = NOW + 20 * 60_000
    useAccountUsageStore.setState({ byAccount: {
      'claude-code:a': { at: NOW, identity: loginA, fiveHour: { pct: 100, resetsAt: reset / 1000 },
        sevenDay: { pct: mode === 'weekly high' ? 95 : 94, resetsAt: NOW / 1000 + 86_400 } },
      'claude-code:b': { at: NOW, fiveHour: { pct: 10 }, sevenDay: { pct: 10 } }
    } })
    useAgentAccountsStore.setState(s => ({ statuses: { ...s.statuses, 'claude-code:b': { state: 'connected' } } }))
    useAccountPoolStore.setState({ blocks: { a: reset } })
    start()
    limit()
    await flush()
    if (mode === 'weekly high') {
      expect(leaf().accountId).toBe('b')
      expect(io.log).toHaveBeenCalledWith(id(), 'switched', { waitedS: 0, trigger: 'hard-limit',
        window: 'seven-day', pct: 95, threshold: 95, minutesUntilReset: 1440 })
      return
    }
    expect(current()).toMatchObject({ phase: 'waiting-reset', resumeAt: reset + RESET_GRACE_MS, trigger: 'hard-limit' })
    if (mode === 'restart') {
      stop()
      rotations().drop(id())
      useAccountUsageStore.setState(s => ({ byAccount: { 'claude-code:b': s.byAccount['claude-code:b'] } }))
      start()
      session()
    }
    if (mode === 'weekly later') {
      useAccountUsageStore.setState({ byAccount: { 'claude-code:a': { at: NOW, identity: loginA,
        sevenDay: { pct: 96, resetsAt: NOW / 1000 + 86_400 } } } })
      await wake()
      vi.setSystemTime(NOW + RESET_GRACE_MS)
      await wake()
      tickPoolRotations()
      await flush()
      expect(leaf().accountId).toBe('b')
      expect(current()?.reason).toMatchObject({ window: 'seven-day', pct: 96 })
      return
    }
    if (mode === 'already working') {
      agent('working', NOW + 100)
      agent('idle', NOW + 200)
    }
    await wake()
    expect(current()?.resumeAt).toBe(reset + RESET_GRACE_MS)
    vi.setSystemTime(reset + RESET_GRACE_MS)
    await wake()
    expect(io.transfer).not.toHaveBeenCalled()
    expect(leaf().accountId).toBe('a')
    expect(io.deliver).toHaveBeenCalledTimes(mode === 'already working' ? 0 : 1)
  })

  it.each([84, 85])('compares a near weekly hard limit against the five-hour threshold (%s)', async pct => {
    const reset = NOW + 19 * 60_000
    useAccountPoolStore.setState({ pools: [{ ...pool, threshold: 85 }], blocks: { a: reset } })
    useAccountUsageStore.setState({ byAccount: { 'claude-code:a': { at: NOW, identity: loginA,
      fiveHour: { pct, resetsAt: NOW / 1000 + 7200 }, sevenDay: { pct: 100, resetsAt: reset / 1000 } } } })
    start()
    io.limit.forEach(cb => cb({ terminalId: id(), spawnId: io.spawn, sessionId: 's', atMs: NOW, window: 'weekly', identity: loginA }))
    await flush()
    if (pct === 84) {
      expect(current()).toMatchObject({ phase: 'waiting-reset', resumeAt: reset + RESET_GRACE_MS })
      expect(io.transfer).not.toHaveBeenCalled()
    } else {
      expect(current()).toMatchObject({ phase: 'switching', reason: { window: 'five-hour', threshold: 85, pct } })
    }
  })

  it.each(['changed', 'both'])('revalidates both windows during a hold (%s)', async mode => {
    start()
    preparing(NOTICE_FALLBACK_MS + 1)
    io.draft = true
    tickPoolRotations()
    await flush()
    if (mode === 'changed') useAccountUsageStore.setState({ byAccount: {} })
    else {
      vi.setSystemTime(NOW + 40 * 60_000)
      useAccountUsageStore.setState({ byAccount: { 'claude-code:a': { at: NOW, identity: loginA,
        fiveHour: { pct: 95, resetsAt: NOW / 1000 + 3600 }, sevenDay: { pct: 97, resetsAt: NOW / 1000 + 86_400 } } } })
    }
    io.draft = false
    tickAccountSwitches()
    await flush()
    if (mode === 'changed') {
      expect(io.log).toHaveBeenCalledWith(id(), 'dropped', expect.objectContaining({ reason: 'outdated' }))
      expect(io.transfer).not.toHaveBeenCalled()
    } else {
      expect(leaf().accountId).toBe('b')
      expect(io.log).toHaveBeenCalledWith(id(), 'switched', expect.objectContaining({ window: 'seven-day', threshold: 95, pct: 97 }))
      session()
      agent('idle')
      await flush()
      tickPoolRotations()
      expect(current()).toMatchObject({ phase: 'idle', reason: { window: 'seven-day', pct: 97 },
        lastRotationCycle: `a|seven-day|${NOW / 1000 + 86_400}` })
      expect(io.transfer).toHaveBeenCalledOnce()
    }
  })

  it('records and announces a switch although the respawn resets the detector first', async () => {
    start()
    limit()
    await flush()
    expect(leaf().accountId).toBe('b')
    expect(current()?.phase).toBe('switching')
    expect(events()).toEqual(['queued', 'switched'])
    session()
    expect(titles()).toEqual([expect.stringMatching(/moved from .* to b/)])
    expect(io.notify.mock.calls[0][0].detail).toContain('5-hour usage 100%')
    agent('idle', NOW + 100)
    await flush()
    expect(io.deliver).toHaveBeenCalledOnce()
  })

  it.each(['copied', 'cleared'])('continues in the copy Claude makes for another login, never after /clear (%s)', async mode => {
    start()
    limit()
    await flush()
    session()
    // Claude opens with its ownership dialog: a wait, not work.
    agent('blocked', NOW + 100)
    io.copying = true
    agent('idle', NOW + 200)
    await flush()
    expect(io.deliver).not.toHaveBeenCalled()
    expect(current()?.phase).toBe('switching')
    update({ sessionId: 'copy' })
    io.copying = false
    if (mode === 'copied') io.copied!(id(), 'new', 's', 'copy')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(current()?.phase).toBe('idle')
    if (mode === 'copied') {
      expect(io.deliver).toHaveBeenCalledOnce()
      expect(delivery().options.valid!()).toBe(true)
    } else {
      expect(io.deliver).not.toHaveBeenCalled()
      expect(titles().at(-1)).toContain('the pane is now in another conversation')
      expect(events().at(-1)).toBe('continue-skipped')
    }
  })

  it.each(['startup', 'first message', 'fixed startup', 'fixed first message', 'fixed missing copy startup',
    'fixed uncached startup', 'fixed fresh startup'])('carries interrupted work through both Claude prompts exactly once at %s', async mode => {
    const fixed = mode.startsWith('fixed')
    window.localStorage.setItem('swarmterm.resumeAfterSwitch', 'full')
    useAgentAccountsStore.setState(s => ({ statuses: { ...s.statuses,
      'claude-code:b': { state: 'connected', identity: 'b'.repeat(64) } } }))
    io.copying = undefined
    io.screen = retry('4:20pm', ' · /usage-credits to continue now\nmcp ✓ | Opus 5.6 (1M context) ctx 220k/1.0M 22%')
    useAccountSwitchScheduler()
    fixedLimit()
    if (mode.includes('uncached')) {
      useAgentAccountsStore.setState({ statuses: { 'claude-code:a': { state: 'connected', identity: loginA } } })
      const read = vi.spyOn(useAgentAccountsStore.getState(), 'refreshStatus').mockImplementation(async () => {
        const login = { state: 'connected' as const, identity: 'b'.repeat(64) }
        useAgentAccountsStore.setState(s => ({ statuses: { ...s.statuses, 'claude-code:b': login } }))
        return login
      })
      requestAccountSwitch(id(), 'b')
      expect(read).toHaveBeenCalledWith('claude-code', 'b', false)
      read.mockRestore()
    } else if (fixed) requestAccountSwitch(id(), 'b')
    else joinAfterLimit()
    await flush()
    expect(io.transfer).toHaveBeenCalledOnce()
    expect(leaf().accountId).toBe('b')
    const target = fixed ? 'person@example.test' : "person@example.test (person@example.test's Organization)"
    const draw = (options: string[], selected: number) =>
      options.map((o, i) => (i === selected ? '❯ ' : '  ') + o).join('\n')
    const owner = (at: number) => [
      'This session belongs to another account', 'Started as    another account',
      'Logged in as  person@example.test', fixed ? '' : "              (person@example.test's Organization)",
      draw(['Exit Claude Code', 'Change login', 'Copy to ' + target + ' and continue'], at),
      'enter to confirm · esc to exit'
    ].join('\n')
    const consent = (at: number) => [
      'Copy this session to ' + target + '?',
      'Continuing this conversation in a new account shares its history,', 'including',
      'the files that Claude read, with that account.' + (fixed ? '' : " Its organization's admins may be able to read it."),
      draw(['Continue', 'Go Back'], at), 'enter to confirm · esc to cancel'
    ].join('\n')
    const early = mode.endsWith('startup')
    io.screen = early ? owner(0) : ''
    agent(early ? 'blocked' : 'idle')
    await vi.advanceTimersByTimeAsync(800)
    expect(io.write).not.toHaveBeenCalled()
    update({ sessionId: 's' })
    session()
    if (!early) {
      // Some CLI versions ask only when the first message is submitted.
      // The copy carries that message, so a second delivery would repeat it.
      await vi.advanceTimersByTimeAsync(5000)
      expect(io.deliver).toHaveBeenCalledOnce()
      expect(delivery().options.valid!()).toBe(true)
      io.screen = owner(0)
      agent('blocked')
    }
    for (const frame of [owner(1), owner(2), consent(1), consent(0), '']) {
      io.write.mockImplementationOnce(async () => { io.screen = frame })
    }
    await vi.advanceTimersByTimeAsync(3000)
    expect(io.write.mock.calls.map(([, spawn, key]) => [spawn, key])).toEqual(
      ['\x1b[B', '\x1b[B', '\r', '\x1b[A', '\r'].map(key => ['new', key]))
    expect(io.deliver).toHaveBeenCalledTimes(early ? 0 : 1)
    if (mode.includes('missing copy')) {
      agent('idle')
      await vi.advanceTimersByTimeAsync(121_000)
      expect(io.deliver).not.toHaveBeenCalled()
      expect(usePendingSwitchStore.getState().recovery[id()]).toBe('attention')
      return
    }
    update({ sessionId: 'copy' })
    if (mode.includes('fresh')) {
      io.session.forEach(cb => cb({ terminalId: id(), agentId: 'claude-code', sessionId: 'copy',
        spawnId: io.spawn, fresh: true, atMs: Date.now() }))
      agent('idle')
      await vi.advanceTimersByTimeAsync(10_000)
      expect(io.deliver).not.toHaveBeenCalled()
      return
    }
    session('copy')
    agent('idle')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(io.deliver).toHaveBeenCalledOnce()
    expect(io.deliver.mock.calls[0][2]).toContain('cut off by the limit')
    expect(delivery().options.valid!()).toBe(early)
  })

  it('says so when the pane moves although the agent was never told', async () => {
    start()
    preparing(NOTICE_FALLBACK_MS + 1)
    io.draft = true
    tickPoolRotations()
    await flush()
    expect(events()).toEqual(['notice-undelivered', 'queued'])
    expect(titles()).toEqual([expect.stringContaining('could not be told to wrap up')])
    io.draft = false
    tickAccountSwitches()
    await flush()
    expect(leaf().accountId).toBe('b')
    session()
    agent('idle', NOW + 100)
    await flush()
    expect(io.deliver.mock.calls[0][2]).toContain('moved this session to another account')
  })

  it('does not claim a missing notice when the agent was told', async () => {
    start()
    preparing(NOTICE_FALLBACK_MS + 1)
    rotations().patch(id(), { noticeAt: NOW - 60_000, handoffs: 'written' })
    tickPoolRotations()
    await flush()
    expect(events()).toEqual(['queued', 'switched'])
    expect(titles()).toEqual([])
  })

  it.each(['user', 'pool'] as const)('restarts a pane without any turn on the other account (%s)', async source => {
    start()
    io.transfer.mockResolvedValueOnce(false)
    noteSessionReported(id(), 'old', 's', true)
    if (source === 'user') requestAccountSwitch(id(), 'b')
    else rotations().switchNow(id(), 'b')
    await flush()
    expect(leaf()).toMatchObject({ accountId: 'b', sessionId: undefined, resumeSessionId: undefined })
    expect(usePendingSwitchStore.getState().error[id()]).toBeUndefined()
    expect(io.log).toHaveBeenLastCalledWith(id(), 'switched', expect.objectContaining({ fresh: true }))
    if (source === 'pool') {
      expect(titles()).toEqual([expect.stringMatching(/moved from .* to b/)])
      expect(current()?.phase).toBe('idle')
      await vi.advanceTimersByTimeAsync(130_000)
      expect(titles()).toHaveLength(1)
    }
  })

  it.each(['turn', 'resumed', 'other process', 'no proof'])('still refuses a missing transcript that had content (%s)', async mode => {
    start()
    io.transfer.mockResolvedValueOnce(false)
    noteSessionReported(id(), mode === 'other process' ? 'older' : 'old', 's', mode !== 'no proof')
    if (mode === 'turn') noteSessionTurn(id())
    if (mode === 'resumed') update({ resumeSessionId: 's' })
    requestAccountSwitch(id(), 'b')
    await flush()
    expect(leaf()).toMatchObject({ accountId: 'a', sessionId: 's' })
    expect(usePendingSwitchStore.getState().error[id()]).toContain('Conversation unavailable')
    expect(io.log).toHaveBeenLastCalledWith(id(), 'failed', expect.objectContaining({ source: 'user' }))
  })

  it('logs a manual switch and its cancellation', async () => {
    start()
    io.draft = true
    requestAccountSwitch(id(), 'b')
    await flush()
    requestAccountSwitch(id(), 'a')
    expect(io.log.mock.calls.map(c => c.slice(1))).toEqual([
      ['queued', { hold: 'draft', source: 'user' }], ['dropped', { reason: 'cancelled', source: 'user' }]])
  })

  const retry = (when: string, extra = '') => [
    '────────────────', '❯ ', '────────────────',
    '⚠ Usage limit reached · limit resets ' + when,
    'Continuing automatically at ' + when + ' · esc', 'to cancel' + extra
  ].join('\n')

  const reset = NOW + 5 * 3_600_000
  function fixedLimit() {
    useAppStore.getState().setPanePool(leaf().id, undefined)
    rotations().drop(id())
    start()
    limit()
    expect(io.setBlock).toHaveBeenCalledWith('a', reset, loginA)
    useAccountPoolStore.setState({ blocks: { a: reset } })
    vi.setSystemTime(NOW + 78_000)
    expect(current()).toBeUndefined()
    expect(io.transfer).not.toHaveBeenCalled()
  }

  function joinAfterLimit() {
    expect(useAppStore.getState().setPanePool(leaf().id, 'p')).toEqual({ joined: true })
    // The wrap-up tick creates the rotation entry on membership.
    rotations().ensure(id(), 'p', leaf().accountId ?? null)
    tickPoolRotations()
  }

  it.each(['blocked', 'working'] as const)('holds a fixed retry with background work and switches without Esc (%s)', async state => {
    useAccountSwitchScheduler()
    fixedLimit()
    io.screen = retry('9:50pm', ' · /usage-credits to continue now\n⏵⏵ auto mode on · 4 background tasks · ← 5 agents · ↓ to manage\n● main\n○ Example-Dev-4 Opus 5.6 low ██░░░░░░ 252.8k/1.0M | completed\n2h21m\n    Polling example.log for benchmark rounds')
    agent(state)
    requestAccountSwitch(id(), 'b')
    await flush()
    expect(usePendingSwitchStore.getState().hold[id()]).toBe('background')
    expect(io.transfer).not.toHaveBeenCalled()
    io.screen = retry('9:50pm')
    tickAccountSwitches()
    await flush()
    expect(leaf().accountId).toBe('b')
    expect(io.write).not.toHaveBeenCalled()
  })

  it('keeps new work protected even if the previous countdown remains painted', async () => {
    fixedLimit()
    io.screen = retry('9:50pm')
    agent('working')
    io.session.forEach(cb => cb({ terminalId: id(), agentId: 'claude-code', sessionId: 's',
      spawnId: io.spawn, prompt: true, atMs: Date.now() }))
    requestAccountSwitch(id(), 'b')
    await flush()
    expect(io.transfer).not.toHaveBeenCalled()
  })

  it.each(['before', 'during', 'after', 'member before', 'member during'])('reads a missing fixed login locally (pick %s)', async timing => {
    useAppStore.getState().setPanePool(leaf().id, undefined)
    if (!timing.startsWith('member')) useAccountPoolStore.setState({ pools: [] })
    else io.setBlock.mockImplementationOnce(async () => { useAccountPoolStore.setState({ blocks: { a: reset } }) })
    useAgentAccountsStore.setState({ statuses: {} })
    const read = vi.spyOn(useAgentAccountsStore.getState(), 'refreshStatus').mockImplementation(async () => {
      await Promise.resolve()
      useAgentAccountsStore.setState({ statuses: { 'claude-code:a': { state: 'connected', identity: loginA } } })
      return useAgentAccountsStore.getState().statuses['claude-code:a']
    })
    try {
      start()
      if (timing.endsWith('before')) requestAccountSwitch(id(), 'b')
      limit()
      io.screen = retry('9:50pm', '\n⏵⏵ auto mode on · 4 background tasks · ← 5 agents · ↓ to manage')
      if (timing.endsWith('during')) requestAccountSwitch(id(), 'b')
      await flush()
      if (timing === 'after') await vi.advanceTimersByTimeAsync(6000)
      expect(read).toHaveBeenCalledWith('claude-code', 'a', false)
      expect(read).toHaveBeenCalledOnce()
      if (timing === 'after') requestAccountSwitch(id(), 'b')
      await flush()
      expect(usePendingSwitchStore.getState().hold[id()]).toBe('background')
      io.screen = retry('9:50pm')
      agent('working')
      tickAccountSwitches()
      await flush()
      expect(leaf().accountId).toBe('b')
    } finally { read.mockRestore() }
  })

  it('keeps probing the same build through a new turn even after the cutoff clears', async () => {
    const jobs = vi.spyOn(terminal, 'terminalBackgroundWork').mockResolvedValue('build')
    try {
      useAccountSwitchScheduler()
      fixedLimit()
      requestAccountSwitch(id(), 'b')
      await flush()
      expect(usePendingSwitchStore.getState().hold[id()]).toBe('background')
      agent('working')
      await flush()
      expect(usePendingSwitchStore.getState().hold[id()]).toBe('agent-working')
      agent('idle')
      await vi.advanceTimersByTimeAsync(5000)
      expect(usePendingSwitchStore.getState().hold[id()]).toBe('background')
      expect(io.transfer).not.toHaveBeenCalled()
      jobs.mockResolvedValue('')
      tickAccountSwitches()
      await flush()
      expect(leaf().accountId).toBe('b')
    } finally { jobs.mockRestore() }
  })

  it.each(['ask', 'new login', 'new turn', 'new prompt', 'unrelated session', 'ordinary', 'cancel replacement'])('skips fixed continuation on %s', async reason => {
    if (reason !== 'ask') window.localStorage.setItem('swarmterm.resumeAfterSwitch', 'full')
    useAgentAccountsStore.setState(s => ({ statuses: { ...s.statuses,
      'claude-code:b': { state: 'connected', identity: 'b'.repeat(64) } } }))
    useAccountSwitchScheduler()
    if (reason === 'ordinary') {
      useAppStore.getState().setPanePool(leaf().id, undefined)
      start()
    } else fixedLimit()
    requestAccountSwitch(id(), 'b')
    await flush()
    expect(leaf().accountId).toBe('b')
    const resumed = reason === 'unrelated session' ? 'other' : 's'
    update({ sessionId: resumed })
    session(resumed)
    if (reason === 'new login') useAgentAccountsStore.setState({ statuses: {
      'claude-code:b': { state: 'connected', identity: 'c'.repeat(64) }
    } })
    if (reason === 'new turn') agent('working')
    if (reason === 'new prompt') io.session.forEach(cb => cb({ terminalId: id(), agentId: 'claude-code',
      sessionId: 's', spawnId: io.spawn, prompt: true, atMs: Date.now() }))
    if (reason === 'cancel replacement') {
      agent('blocked')
      requestAccountSwitch(id(), 'c')
      usePendingSwitchStore.getState().drop(id())
    }
    agent('idle')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(io.deliver).not.toHaveBeenCalled()
  })

  it.each([true, false])('joins near reset without moving and continues only its own cutoff (own %s)', async own => {
    fixedLimit()
    vi.setSystemTime(reset - 60_000)
    if (!own) update({ sessionId: 'other' })
    joinAfterLimit()
    expect(current()).toMatchObject({ phase: 'waiting-reset', trigger: own ? 'hard-limit' : 'blocked' })
    vi.setSystemTime(reset + RESET_GRACE_MS)
    await wake()
    expect(io.transfer).not.toHaveBeenCalled()
    expect(io.deliver).toHaveBeenCalledTimes(own ? 1 : 0)
  })

  it('continues the interrupted fixed pane once on joining a pool, even after the timer disappears', async () => {
    fixedLimit()
    joinAfterLimit()
    await flush()
    expect(current()).toMatchObject({ trigger: 'hard-limit', phase: 'switching' })
    expect(leaf().accountId).toBe('b')
    session()
    agent('idle')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(io.deliver).toHaveBeenCalledOnce()
    expect(io.deliver.mock.calls[0][2]).toContain('Your previous turn was cut off')
  })

  it.each(['outside', 'different pool', 'ordinary', 'resumed', 'expired', 'fresh'])(
    'continues a carried provisional join only after its own fixed pane cutoff (%s)', async mode => {
      useAppStore.getState().setPanePool(leaf().id, undefined)
      rotations().drop(id())
      const target = { ...pool, members: ['b'] }
      useAccountPoolStore.setState({ pools: mode === 'different pool' ? [target, { ...pool, id: 'other' }] : [target] })
      start()
      if (mode !== 'ordinary') limit()
      if (mode === 'different pool') useAccountPoolStore.setState({ blocks: { a: reset } })
      else expect(io.setBlock).not.toHaveBeenCalled()
      if (mode === 'expired') vi.setSystemTime(reset + 1)
      if (mode === 'resumed') {
        agent('working', NOW + 100)
        agent('idle', NOW + 200)
        vi.setSystemTime(NOW + 5_000)
      }
      if (mode === 'fresh') {
        io.transfer.mockResolvedValueOnce(false)
        noteSessionReported(id(), 'old', 's', true)
      }
      const join = useAppStore.getState().setPanePool(leaf().id, 'p')
      expect(join).toEqual({ joined: true, switchTo: { accountId: 'b' } })
      if (!join.joined || !join.switchTo) throw new Error('Expected to join on another account')
      requestAccountSwitch(id(), join.switchTo.accountId, undefined, 'p')
      await flush()
      expect(leaf()).toMatchObject({ accountId: 'b', poolId: 'p' })
      session()
      agent('idle')
      await vi.advanceTimersByTimeAsync(5000)
      expect(io.deliver).toHaveBeenCalledTimes(mode === 'outside' || mode === 'different pool' ? 1 : 0)
    })

  it.each(['work', 'late event', 'session', 'spawn', 'login', 'expiry', 'cleared block', 'other pane'])(
    'does not forward a fixed pane cutoff after %s', async reason => {
      fixedLimit()
      if (reason === 'work' || reason === 'late event') {
        agent('working')
        agent('idle', Date.now() + 100)
        vi.setSystemTime(Date.now() + 5000)
        if (reason === 'late event') io.limit.forEach(cb => cb({ terminalId: id(), spawnId: io.spawn, sessionId: 's',
          atMs: NOW, identity: loginA, window: 'five-hour' }))
      }
      if (reason === 'session') update({ sessionId: 'other' })
      if (reason === 'spawn') io.spawn = 'replacement'
      if (reason === 'login') useAgentAccountsStore.setState({ statuses: {
        'claude-code:a': { state: 'connected', identity: 'c'.repeat(64) }
      } })
      if (reason === 'expiry') vi.setSystemTime(reset + 1)
      if (reason === 'cleared block') useAccountPoolStore.setState({ blocks: {} })
      if (reason === 'other pane') {
        update({ terminalId: 'sibling' })
        agent('idle', NOW)
      }
      // Another pane can keep the account blocked after our own cutoff ends.
      useAccountPoolStore.setState({ blocks: { a: reset + 3_600_000 } })
      joinAfterLimit()
      await flush()
      expect(current()).toMatchObject({ trigger: 'blocked', phase: 'switching' })
      session(leaf().resumeSessionId)
      agent('idle')
      await flush()
      expect(current()?.phase).toBe('idle')
      expect(io.deliver).not.toHaveBeenCalled()
    })

  it.each([
    ['threshold', retry('1am', ' · /usage-credits to continue now\n⎇ dev | mcp ✓')],
    ['member', retry('13:30', ' · /usage-credits to continue now')],
    ['joining', retry('Jan 2, 1am', ' · /usage-credits to continue now')],
    ['joining', retry('1am')]
  ])('moves a fixed account past the live Claude retry timer without Esc (%s, case %#)', async (mode, screen) => {
    io.screen = screen
    start()
    if (mode === 'joining') {
      useAccountPoolStore.setState({ pools: [{ ...pool, members: ['b'] }] })
      requestAccountSwitch(id(), 'b', undefined, 'p')
    } else if (mode === 'threshold') {
      preparing(NOTICE_FALLBACK_MS + 1)
      tickPoolRotations()
    } else {
      useAccountPoolStore.setState({ blocks: { a: NOW + 3_600_000 } })
      tickPoolRotations()
    }
    await flush()
    expect(usePendingSwitchStore.getState().hold[id()]).toBeUndefined()
    expect(io.transfer).toHaveBeenCalledOnce()
    expect(leaf()).toMatchObject({ accountId: 'b', poolId: 'p' })
    if (mode === 'threshold') {
      io.screen = ''
      session()
      agent('idle', NOW + 100)
      await flush()
      expect(io.deliver).toHaveBeenCalledOnce()
    }
  })

  it.each(['draft', 'question', 'hook', 'turn', 'change during copy'])('keeps the retry switch queued for a %s', async mode => {
    start()
    io.screen = retry('13:30')
    if (mode === 'draft') io.screen = io.screen.replace('❯ ', '❯ keep me')
    if (mode === 'question') io.screen += '\nEnter to confirm · Esc to cancel'
    if (mode === 'hook') io.dialog = true
    if (mode === 'turn') agent('working')
    if (mode === 'change during copy') io.transfer.mockImplementationOnce(async () => {
      io.screen += '\nEnter to confirm · Esc to cancel'
      return true
    })
    useAccountPoolStore.setState({ blocks: { a: NOW + 3_600_000 } })
    tickPoolRotations()
    await flush()
    expect(leaf().accountId).toBe('a')
    expect(io.transfer).toHaveBeenCalledTimes(mode === 'change during copy' ? 1 : 0)
    expect(usePendingSwitchStore.getState().hold[id()]).toBe(
      mode === 'draft' ? 'draft' : mode === 'turn' ? 'agent-working' : 'agent-blocked')
  })

  it('never overrides an open dialog after the 15 minute detector timeout', async () => {
    start()
    io.dialog = true
    useAccountPoolStore.setState({ blocks: { a: NOW + 3_600_000 } })
    tickPoolRotations()
    await flush()
    vi.setSystemTime(NOW + 20 * 60_000)
    tickAccountSwitches()
    await flush()
    expect(io.transfer).not.toHaveBeenCalled()
    expect(usePendingSwitchStore.getState().hold[id()]).toBe('agent-blocked')
  })
})

describe('pool wait runtime', () => {
  it('does not rearm consumed work when a queued hard-limit move falls back to a later reset wait', async () => {
    useAccountPoolStore.setState({ blocks: { a: NOW + 3_600_000 } })
    start()
    io.draft = true
    limit()
    await flush()
    expect(current()).toMatchObject({ phase: 'waiting-idle', target: 'b' })
    agent('working', NOW + 100)
    agent('idle', NOW + 200)
    vi.setSystemTime(NOW + 1000)
    rotations().skipTarget(id(), 'b')
    tickPoolRotations()
    await flush()
    expect(current()?.phase).toBe('waiting-reset')
    expect(savedWait()).toMatchObject({ hardLimit: true, continuedAt: NOW + 100, waitingSince: NOW + 1000 })
    io.draft = false
    vi.setSystemTime(NOW + 3_600_000 + RESET_GRACE_MS)
    await wake()
    expect(current()?.phase).toBe('idle')
    expect(io.deliver).not.toHaveBeenCalled()
    expect(io.transfer).not.toHaveBeenCalled()
  })

  it.each(['resume', 'notify'] as const)('remembers a replacement turn before restart in %s mode', async mode => {
    useAccountPoolStore.setState({ pools: [{ ...pool, whenExhausted: mode }], blocks: { a: NOW + 60_000, b: NOW + 300_000 } })
    start()
    limit()
    expect(current()?.phase).toBe('waiting-reset')
    agent('working', NOW + 100)
    agent('idle', NOW + 200)
    if (mode === 'resume') expect(savedWait()?.continuedAt).toBe(NOW + 100)
    stop()
    rotations().drop(id())
    vi.setSystemTime(NOW + 60_000 + RESET_GRACE_MS)
    start()
    session()
    await wake()
    expect(current()?.phase).toBe('idle')
    expect(io.deliver).not.toHaveBeenCalled()
    expect(io.transfer).not.toHaveBeenCalled()
    if (mode === 'notify') expect(io.notify).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringContaining('free again') }))
  })

  it('rearms only a hard limit newer than the replacement turn, including after restore', async () => {
    useAccountPoolStore.setState({ blocks: { a: NOW + 60_000, b: NOW + 300_000 } })
    start()
    limit()
    agent('working', NOW + 100)
    agent('idle', NOW + 200)
    stop()
    rotations().drop(id())
    start()
    session()
    limit() // replay of the original event, still stamped NOW
    expect(savedWait().continuedAt).toBe(NOW + 100)
    vi.setSystemTime(NOW + 500)
    limit()
    expect(savedWait().continuedAt).toBeUndefined()
    vi.setSystemTime(NOW + 60_000 + RESET_GRACE_MS)
    await wake()
    expect(io.deliver).toHaveBeenCalledOnce()
    expect(io.deliver.mock.calls[0][2]).toContain('cut off')
  })

  it.each(['getItem', 'setItem'] as const)('consumes an existing saved key when %s failed during remount', async method => {
    restoreWait()
    await flush()
    expect(savedWait()?.hardLimit).toBe(true)
    stop()
    const broken = vi.spyOn(window.localStorage, method).mockImplementation(() => { throw Error('unavailable') })
    try { start() } finally { broken.mockRestore() }
    session()
    await wake()
    expect(savedWait()?.hardLimit).toBe(true)
    expect(delivery(1).options.beforeWrite?.()).toBe(true)
    expect(saved()).toEqual({})
    stop()
    rotations().drop(id())
    start()
    session()
    await wake()
    expect(io.deliver).toHaveBeenCalledTimes(2)
  })

  it('keeps an unstarted prompt across pause and restart and consumes it only on first paste', async () => {
    restoreWait()
    await flush()
    const first = delivery()
    expect(savedWait()).toMatchObject({ hardLimit: true, fromIdentity: loginA })
    expect(saved().s).toBeUndefined()
    rotations().setPaused(id(), true)
    expect(first.cancel).toHaveBeenCalledOnce()
    expect(first.options.beforeWrite?.()).toBe(false)
    first.callbacks.failed('late error')
    expect(savedWait()).toMatchObject({ paused: true, fromIdentity: loginA })
    stop()
    rotations().drop(id())
    start()
    session()
    await wake()
    expect(io.deliver).toHaveBeenCalledOnce()
    rotations().setPaused(id(), false)
    await wake()
    expect(io.deliver).toHaveBeenCalledTimes(2)
    expect(savedWait()).toBeDefined()
    expect(delivery(1).options.beforeWrite?.()).toBe(true)
    expect(saved()).toEqual({})
    expect(delivery(1).options.beforeWrite?.()).toBe(false)
  })

  it.each(['native', 'block'])('retains a wait when %s arrives before the paste', async reason => {
    restoreWait()
    await flush()
    const attempt = delivery()
    if (reason === 'native') {
      io.screen = '────────────────\n❯ \n────────────────\n⚠ Usage limit reached · limit resets 1am\nContinuing automatically at 1am · esc to cancel · /usage-credits to continue now'
    } else {
      useAccountPoolStore.setState({ blocks: { a: NOW + 60_000, b: NOW + 120_000 } })
    }
    expect(attempt.options.valid?.()).toBe(false)
    attempt.callbacks.failed('state changed before paste')
    await wake()
    expect(savedWait()).toMatchObject({ hardLimit: true, fromIdentity: loginA })
    expect(current()?.phase).toBe('waiting-reset')
    expect(io.deliver).toHaveBeenCalledOnce()
    expect(io.notify).not.toHaveBeenCalled()
    io.screen = ''
    vi.setSystemTime(NOW + 60_000 + RESET_GRACE_MS)
    await wake()
    expect(io.deliver).toHaveBeenCalledTimes(2)
  })

  it.each(['getItem', 'setItem'] as const)('withholds the paste when storage %s fails at release', async method => {
    restoreWait()
    await flush()
    const attempt = delivery()
    const broken = vi.spyOn(window.localStorage, method).mockImplementation(() => { throw Error('unavailable') })
    try {
      expect(attempt.options.beforeWrite?.()).toBe(false)
    } finally { broken.mockRestore() }
    expect(savedWait()?.hardLimit).toBe(true)
    expect(attempt.cancel).toHaveBeenCalledOnce()
    await wake()
    expect(delivery(1).options.beforeWrite?.()).toBe(true)
    expect(saved()).toEqual({})
  })

  it.each(['failure', 'remount'])('does not replay an ambiguous write after %s', async reason => {
    restoreWait()
    await flush()
    const attempt = delivery()
    expect(attempt.options.beforeWrite?.()).toBe(true)
    rotations().setPaused(id(), true)
    expect(saved()).toEqual({})
    if (reason === 'failure') attempt.callbacks.failed('lost acknowledgement')
    stop()
    start()
    rotations().setPaused(id(), false)
    session()
    await wake()
    expect(current()?.phase).toBe('idle')
    expect(saved()).toEqual({})
    expect(io.deliver).toHaveBeenCalledOnce()
  })

  it('keeps copied sessions independent through restart, cancellation and pane removal', () => {
    const ws = useAppStore.getState().workspaces[0]
    const second = { ...leaf(), id: 'other-pane', terminalId: 'second', accountId: 'b' }
    useAppStore.setState({ workspaces: [
      { ...ws, savedId: 'first-workspace' },
      { ...ws, savedId: 'second-workspace', id: 'other', layout: second, focusedLeafId: second.id }
    ] })
    useAccountPoolStore.setState({ blocks: { a: NOW + 60_000, b: NOW + 120_000 } })
    start()
    rotations().ensure('second', 'p', 'b')
    for (const tid of [id(), 'second']) rotations().setPhase(tid, 'waiting-reset', { trigger: 'hard-limit' })
    expect(Object.values(saved()).map(e => e.fromAccount)).toEqual(['a', 'b'])
    stop()
    rotations().drop(id())
    rotations().drop('second')
    start()
    expect(current()).toMatchObject({ phase: 'waiting-reset', fromAccount: 'a' })
    expect(rotations().get('second')).toMatchObject({ phase: 'waiting-reset', fromAccount: 'b' })
    rotations().cancelWait(id())
    expect(savedWait()?.suppressed).toBe(true)
    expect(Object.values(saved())).toHaveLength(2)
    rotations().drop(id())
    expect(Object.values(saved())).toEqual([expect.objectContaining({ fromAccount: 'b', sessionId: 's' })])
    rotations().drop('second')
    expect(saved()).toEqual({})
  })

  const login = (name: string, revision: string) => {
    const identity = 'f'.repeat(64) + ':' + name.repeat(64)
    useAgentAccountsStore.setState({ statuses: { 'claude-code:a': { state: 'connected', identity, revision } } })
    return identity
  }

  it.each([false, true])('rejects a different login in the same profile after a long wait (restart %s)', async (restart) => {
    const original = login('a', 'first')
    useAccountPoolStore.setState({ blocks: { a: NOW + 60_000, b: NOW + 120_000 } })
    start()
    tickPoolRotations()
    limit()
    expect(savedWait()).toMatchObject({ fromIdentity: original })
    if (restart) {
      stop()
      rotations().drop(id())
      useAgentAccountsStore.setState({ statuses: {} })
      start()
      session()
      expect(savedWait()).toMatchObject({ fromIdentity: original })
    }
    login('b', 'second')
    vi.setSystemTime(NOW + 60_000 + RESET_GRACE_MS)
    await wake()
    expect(current()?.phase).toBe('idle')
    expect(saved()).toEqual({})
    expect(io.transfer).not.toHaveBeenCalled()
    expect(io.deliver).not.toHaveBeenCalled()
  })

  it('drops a queued post-wait switch if its source login changes before the copy', async () => {
    login('a', 'first')
    useAccountPoolStore.setState({ blocks: { a: NOW + 3_600_000, b: NOW + 60_000 } })
    start()
    tickPoolRotations()
    limit()
    vi.setSystemTime(NOW + 60_000 + RESET_GRACE_MS)
    await wake()
    expect(current()).toMatchObject({ phase: 'waiting-idle', target: 'b' })
    login('b', 'second')
    tickPoolRotations()
    await flush()
    expect(io.transfer).not.toHaveBeenCalled()
    expect(current()?.phase).toBe('idle')
  })

  it('holds a bound wait if its metadata disappears during revalidation', async () => {
    login('a', 'first')
    useAccountPoolStore.setState({ blocks: { a: NOW + 60_000, b: NOW + 120_000 } })
    start()
    tickPoolRotations()
    limit()
    io.refresh.mockImplementationOnce(async () => { useAgentAccountsStore.setState({ statuses: {} }) })
    vi.setSystemTime(NOW + 60_000 + RESET_GRACE_MS)
    await wake()
    expect(io.deliver).not.toHaveBeenCalled()
    expect(current()?.phase).toBe('waiting-reset')
    login('a', 'renewed')
    await wake()
    expect(io.deliver).toHaveBeenCalledOnce()
  })

  it('resumes across credential refresh when the original login is unchanged', async () => {
    login('a', 'first')
    useAccountPoolStore.setState({ blocks: { a: NOW + 60_000, b: NOW + 120_000 } })
    start()
    tickPoolRotations()
    limit()
    login('a', 'renewed')
    vi.setSystemTime(NOW + 60_000 + RESET_GRACE_MS)
    await wake()
    expect(io.deliver).toHaveBeenCalledOnce()
  })

  it('preserves an adopted wait through slow inventory loading and forces a login reread when ready', async () => {
    useAccountPoolStore.setState({ loaded: false, pools: [] })
    restoreWait()
    await flush()
    expect(io.refresh).not.toHaveBeenCalled()
    expect(savedWait()).toBeDefined()
    useAccountPoolStore.setState({ loaded: true, pools: [pool] })
    await flush()
    expect(io.refresh).toHaveBeenCalledWith('p', true)
    expect(io.deliver).toHaveBeenCalledOnce()
  })

  it('does not re-key a wait or its prompt after /clear during a login read', async () => {
    io.refresh.mockImplementationOnce(async () => { update({ sessionId: 'other' }) })
    restoreWait()
    await flush()
    expect(saved()).toEqual({})
    expect(current()?.phase).toBe('idle')
    expect(io.deliver).not.toHaveBeenCalled()
  })

  it('requires a matching restored session event before the startup grace elapses', async () => {
    io.status = 'connecting'
    restoreWait()
    io.status = 'running'
    session('other')
    session('s', 'wrong')
    vi.setSystemTime(NOW + 180_000)
    await wake()
    expect(io.refresh).not.toHaveBeenCalled()
    session()
    await flush()
    expect(io.deliver).toHaveBeenCalledOnce()
  })

  it('rechecks the live session on a delayed reset delivery and cancels it on /clear', async () => {
    restoreWait()
    await flush()
    expect(io.deliver).toHaveBeenCalledOnce()
    const { valid } = io.deliver.mock.calls[0][5] as { valid: () => boolean }
    expect(valid()).toBe(true)
    useAccountPoolStore.setState({ blocks: { a: NOW + 60_000 } })
    expect(valid()).toBe(false)
    useAccountPoolStore.setState({ blocks: {} })
    update({ sessionId: 'other' })
    expect(valid()).toBe(false)
    expect(io.deliver.mock.results[0].value).toHaveBeenCalledOnce()
  })

  it('never races a confirmed native retry footer and skips a turn already taken', async () => {
    io.screen = '────────────────\n❯ \n────────────────\n⚠ Usage limit reached · limit resets 1am\nContinuing automatically at 1am · esc to cancel · /usage-credits to continue now'
    restoreWait()
    await flush()
    expect(io.deliver).not.toHaveBeenCalled()
    io.screen = ''
    agent('working', NOW + 1)
    agent('idle', NOW + 2)
    await wake()
    expect(io.deliver).not.toHaveBeenCalled()
    expect(current()?.phase).toBe('idle')
  })

  it('promotes already waiting work after its own limit and persists that reason immediately', async () => {
    useAccountPoolStore.setState({ blocks: { a: NOW + 60_000, b: NOW + 120_000 } })
    start()
    tickPoolRotations()
    expect(savedWait()).toMatchObject({ hardLimit: false, handoffs: 'not-needed' })
    limit()
    expect(savedWait()).toMatchObject({ hardLimit: true, handoffs: 'none' })
    vi.setSystemTime(NOW + 60_000 + RESET_GRACE_MS)
    await wake()
    expect(io.deliver.mock.calls[0][2]).toContain('cut off')
  })

  it('advances a long wait after an earlier reset becomes known', async () => {
    useAccountPoolStore.setState({ blocks: { a: NOW + 5 * 86_400_000, b: NOW + 6 * 86_400_000 } })
    start()
    tickPoolRotations()
    expect(current()?.resumeAt).toBe(NOW + 5 * 86_400_000 + RESET_GRACE_MS)
    useAccountPoolStore.setState({ blocks: { a: NOW + 5 * 86_400_000, b: NOW + 600_000 } })
    await wake()
    expect(savedWait().resumeAt).toBe(NOW + 600_000 + RESET_GRACE_MS)
  })

  it('a paused wait survives restart without acting and can be resumed', async () => {
    useAccountPoolStore.setState({ blocks: { a: NOW + 60_000, b: NOW + 120_000 } })
    start()
    tickPoolRotations()
    rotations().setPaused(id(), true)
    expect(savedWait().paused).toBe(true)
    stop()
    rotations().drop(id())
    vi.setSystemTime(NOW + 60_000 + RESET_GRACE_MS)
    start()
    session()
    await wake()
    expect(current()?.paused).toBe(true)
    expect(io.refresh).not.toHaveBeenCalled()
    rotations().setPaused(id(), false)
    await wake()
    expect(io.refresh).toHaveBeenCalledOnce()
  })

  it('notify only prevents a second automatic move on this block across restarts', async () => {
    const until = NOW + 3_600_000
    useAccountPoolStore.setState({ pools: [{ ...pool, whenExhausted: 'notify' }], blocks: { a: until } })
    restoreWait()
    agent('working', NOW + 1)
    agent('idle', NOW + 2)
    await wake()
    expect(savedWait()).toMatchObject({ suppressed: true, resumeAt: until })
    expect(current()).toMatchObject({ phase: 'idle', suppressedFor: 'a' })
    tickPoolRotations()
    expect(io.transfer).not.toHaveBeenCalled()
    stop()
    rotations().drop(id())
    start()
    tickPoolRotations()
    await flush()
    expect(current()).toMatchObject({ phase: 'idle', suppressedFor: 'a' })
    expect(io.transfer).not.toHaveBeenCalled()
    expect(io.deliver).not.toHaveBeenCalled()
    expect(io.notify).toHaveBeenCalledOnce()
    expect(io.notify).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringContaining('free again') }))
  })
})

describe('pool background work', () => {
  const hold = () => usePendingSwitchStore.getState().hold[id()]
  afterEach(() => {
    vi.restoreAllMocks()
    useSubagentStore.setState({ byId: {}, sessions: {} })
  })

  it.each([false, true])('protects a build even after a waiting helper ends its turn (limited=%s)', async limited => {
    const jobs = vi.spyOn(terminal, 'terminalBackgroundWork').mockResolvedValue('seven')
    start()
    const note = (edge: 'start' | 'stop') => useSubagentStore.getState().note(id(), { generation: 1, edge }, NOW - 200)
    note('start')
    if (limited) limit()
    else rotations().switchNow(id(), 'b')
    await flush()
    expect(hold()).toBe('background')
    note('stop')
    tickAccountSwitches()
    await flush()
    expect(hold()).toBe('background')
    expect(jobs).toHaveBeenCalledWith(id(), 'old')
    expect(io.transfer).not.toHaveBeenCalled()
    expect(JSON.stringify(io.log.mock.calls)).not.toContain('seven')
    jobs.mockResolvedValue('')
    tickAccountSwitches()
    await flush()
    expect(io.transfer).toHaveBeenCalledOnce()
    expect(leaf().accountId).toBe('b')
  })

  it.each(['phone', 'desktop', 'join'])('rechecks the commands accepted on the %s', async via => {
    const jobs = vi.spyOn(terminal, 'terminalBackgroundWork').mockResolvedValue('build')
    start()
    if (via === 'join') requestAccountSwitch(id(), 'b', undefined, 'p')
    else rotations().switchNow(id(), 'b')
    await flush()
    const accept = () => {
      if (via === 'desktop') switchNowForced(id(), 'background', pending())
      else expect(confirmRemoteSwitch(pending(), {
        authorized: () => true, profiles: { from: 'C:/a', to: 'C:/b' }, allowHold: 'background',
      })).toBe(true)
    }
    expect(hold()).toBe('background')
    jobs.mockResolvedValue('changed')
    accept()
    await flush()
    expect(hold()).toBe('background')
    expect(pending().backgroundApproval).toBeUndefined()
    expect(io.transfer).not.toHaveBeenCalled()
    accept()
    await flush()
    expect(leaf().accountId).toBe('b')
  })
})
