import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { collectLeaves, updateLeaf, type LeafNode } from '@/lib/layout-tree'
import { readPoolWaits, savePoolWait } from '@/lib/pool-wait-storage'
import { RESET_GRACE_MS } from '@/lib/pool-wait'
import { useAppStore } from '@/store/app-store'
import { useAccountPoolStore } from '@/store/account-pool-store'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useNotificationPrefStore } from '@/store/notification-pref-store'
import { usePoolRotationStore } from '@/store/pool-rotation-store'
import { usePendingSwitchStore } from '@/store/pending-switch-store'
import type { AccountPool } from '@/tauri/accounts'
import type { AgentSessionEvent } from '@/tauri/sessions'
import type { AgentLimitEvent } from '@/tauri/agent-state'
import { requestAccountSwitch, tickAccountSwitches } from './account-switch-runtime'
import { startPoolRotationRuntime, tickPoolRotations } from './pool-rotation-runtime'
import { startPoolWaitRuntime } from './pool-wait-runtime'

// Real app, queue, rotation, account and detector stores. No terminal, live
// account or IPC. Keep the two event feeds independent to exercise late edges.
const io = vi.hoisted(() => ({
  transfer: vi.fn(async (..._args: unknown[]) => true),
  deliver: vi.fn((..._args: unknown[]) => vi.fn()),
  notify: vi.fn(),
  refresh: vi.fn(async () => {}),
  setBlock: vi.fn(async () => {}),
  session: new Set<(e: AgentSessionEvent) => void>(),
  limit: new Set<(e: AgentLimitEvent) => void>(),
  spawn: 'old', generation: 1, account: 'a', status: 'running',
  screen: '', draft: false, dialog: false
}))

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
  getRemoteInput: () => ({ input: 'message', composer: { empty: !io.draft } }),
  getRemoteScreen: () => io.dialog ? { requestedAt: 123 } : {}
}))
vi.mock('@/tauri/sessions', () => ({
  onAgentSession: async (cb: (e: AgentSessionEvent) => void) => {
    io.session.add(cb)
    return () => io.session.delete(cb)
  },
  transferAgentSession: io.transfer
}))
vi.mock('@/tauri/agent-state', () => ({
  onAgentLimit: async (cb: (e: AgentLimitEvent) => void) => {
    io.limit.add(cb)
    return () => io.limit.delete(cb)
  }
}))
vi.mock('@/tauri/diagnostics', () => ({ poolLog: vi.fn() }))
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
const update = (patch: Partial<LeafNode>) => useAppStore.setState(s => ({
  workspaces: s.workspaces.map(w => ({ ...w, layout: updateLeaf(w.layout, leaf().id, patch) }))
}))
const agent = (state: 'idle' | 'working' | 'blocked', at = Date.now()) =>
  useAgentStateStore.getState().publish(id(), state, { paneWatched: false, nowMs: at })
const session = (sessionId = 's', spawnId = io.spawn) => io.session.forEach(cb =>
  cb({ terminalId: id(), agentId: 'claude-code', spawnId, sessionId, atMs: Date.now() }))
const limit = (sessionId = 's', spawnId = io.spawn) => io.limit.forEach(cb =>
  cb({ terminalId: id(), spawnId, sessionId, atMs: Date.now(), window: 'five-hour' }))
const flush = () => vi.advanceTimersByTimeAsync(0)
const wake = async () => {
  window.dispatchEvent(new Event('focus'))
  await flush()
}
const stops: (() => void)[] = []
function start() {
  stops.push(startPoolRotationRuntime(), startPoolWaitRuntime())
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
  Object.assign(io, { spawn: 'old', generation: 1, account: 'a', status: 'running', screen: '', draft: false, dialog: false })
  const data = new Map<string, string>([['swarmterm.resumeAfterSwitch', 'ask']])
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    setInterval, clearInterval,
    localStorage: { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v) }
  }))
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hasFocus: () => false }))
  useNotificationPrefStore.setState(s => ({ prefs: { ...s.prefs, sound: false, system: false } }))
  usePoolRotationStore.setState({ byId: {}, handlers: {} })
  usePendingSwitchStore.setState({ byId: {}, hold: {}, error: {} })
  useAgentStateStore.setState({ byId: {} })
  useAgentAccountsStore.setState({ error: null, statuses: {}, accounts: ['a', 'b', 'c'].map(key =>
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
      window: 'five-hour', atMs: NOW - 6 * 3_600_000 }))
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
    expect(io.setBlock).toHaveBeenCalledWith('a', NOW + 5 * 3_600_000)
    expect(io.setBlock).toHaveBeenCalledOnce()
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
  it('preserves an adopted wait through slow inventory loading and forces a login reread when ready', async () => {
    useAccountPoolStore.setState({ loaded: false, pools: [] })
    restoreWait()
    await flush()
    expect(io.refresh).not.toHaveBeenCalled()
    expect(saved().s).toBeDefined()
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
    expect(saved().s).toMatchObject({ hardLimit: false, handoffs: 'not-needed' })
    limit()
    expect(saved().s).toMatchObject({ hardLimit: true, handoffs: 'none' })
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
    expect(saved().s.resumeAt).toBe(NOW + 600_000 + RESET_GRACE_MS)
  })

  it('a paused wait survives restart without acting and can be resumed', async () => {
    useAccountPoolStore.setState({ blocks: { a: NOW + 60_000, b: NOW + 120_000 } })
    start()
    tickPoolRotations()
    rotations().setPaused(id(), true)
    expect(saved().s.paused).toBe(true)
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
    expect(saved().s).toMatchObject({ suppressed: true, resumeAt: until })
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
