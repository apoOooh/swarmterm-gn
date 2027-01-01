import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountPool } from '@/tauri/accounts'
import type { HandoffDeliveryCallbacks, HandoffDeliveryOptions } from '@/lib/handoff-delivery'

const fakes = vi.hoisted(() => ({
  arm: vi.fn(async () => ({ handoffDir: 'C:/handoffs/session' })),
  disarm: vi.fn(async (_id: string) => {}),
  claim: vi.fn(async () => 'notice'),
  spawn: vi.fn(() => 'g'),
  cancel: vi.fn(),
  log: vi.fn(),
  deliver: vi.fn((..._args: unknown[]): (() => void) => () => fakes.cancel())
}))
vi.mock('@/lib/terminal-registry', () => ({
  getTerminalSpawnId: fakes.spawn, getTerminalGeneration: () => 1,
  getTerminalAgentId: () => 'claude-code', getTerminalAccountId: () => undefined,
  getTerminalStatus: () => ({ kind: 'running' }), getKeyEventCount: () => 0
}))
vi.mock('@/tauri/pool', () => ({
  poolWrapupArm: fakes.arm, poolWrapupDisarm: fakes.disarm, poolWrapupClaim: fakes.claim
}))
vi.mock('@/tauri/diagnostics', () => ({ poolLog: fakes.log }))
vi.mock('@/lib/handoff-delivery', () => ({ deliverHandoffBrief: fakes.deliver }))
vi.mock('./pool-rotation-runtime', () => ({ dropPoolPending: vi.fn(), notifyPool: vi.fn() }))

import { tickPoolWrapup } from './pool-wrapup-runtime'
import { ownDraft } from '@/lib/own-draft'
import { useAppStore } from '@/store/app-store'
import { useAccountPoolStore } from '@/store/account-pool-store'
import { useAccountUsageStore } from '@/store/account-usage-store'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { useAgentStateStore } from '@/store/agent-state-store'
import { usePoolRotationStore } from '@/store/pool-rotation-store'
import { usePendingSwitchStore } from '@/store/pending-switch-store'

const sessionId = '11111111-2222-4333-8444-555555555555'
const pool: AccountPool = { id: 'p', name: 'p', provider: 'claude-code', members: [null, 'b'], threshold: 80, whenExhausted: 'resume' }
const rotation = () => usePoolRotationStore.getState().get('t')
function pane(session = sessionId) {
  const layout = { type: 'leaf', id: 'a', terminalId: 't', sessionId: session, agentId: pool.provider, poolId: pool.id }
  useAppStore.setState({ workspaces: [{ id: 'w', layout } as never] })
}
function usage(pct: number, resetsAt = Math.floor(Date.now() / 1000) + 3600) {
  useAccountUsageStore.setState({ byAccount: { 'claude-code:': { at: Date.now(), fiveHour: { pct, resetsAt } } } })
}
describe('wrap-up runtime', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    fakes.spawn.mockReturnValue('g')
    pane()
    usage(95)
    useAccountPoolStore.setState({ loaded: true, error: null, pools: [pool], blocks: {} })
    useAgentAccountsStore.setState({ error: null, accounts: [{ id: 'b', agentId: 'claude-code', name: 'B', configDir: 'C:/b' }] })
    useAgentStateStore.setState({ byId: { t: { state: 'idle' } as never } })
    usePendingSwitchStore.setState({ byId: {} })
  })
  afterEach(() => {
    useAppStore.setState({ workspaces: [] })
    tickPoolWrapup()
    vi.useRealTimers()
  })

  it('pins the prompt claim to the exact prepared slot', async () => {
    tickPoolWrapup()
    await Promise.resolve()
    tickPoolWrapup()
    expect(rotation()).toMatchObject({ phase: 'preparing', spawnId: 'g', sessionId })
    const options = fakes.deliver.mock.calls[0][5] as HandoffDeliveryOptions
    expect(options.pool).toBe(true)
    expect(fakes.log).toHaveBeenCalledWith('t', 'notice-armed', { folder: true, trigger: 'threshold',
      window: 'five-hour', pct: 95, threshold: 80, minutesUntilReset: 60 })
    expect(await options.beforePaste!()).toBe('notice')
    expect(fakes.claim).toHaveBeenCalledWith('t', 'g', sessionId, rotation()?.cycleKey)
    usage(10)
    expect(options.valid!()).toBe(false)
    expect(await options.beforePaste!()).toBeNull()
  })

  it('disarms a pending wrap-up when its source enters the reset guard', async () => {
    tickPoolWrapup()
    await Promise.resolve()
    vi.setSystemTime(Date.now() + 40 * 60_000)
    tickPoolWrapup()
    expect(rotation()?.phase).toBe('idle')
    expect(fakes.disarm).toHaveBeenCalledWith('t')
    expect(fakes.deliver).not.toHaveBeenCalled()
  })

  it('remembers a notice that stayed in the input as its own, not the user’s draft', async () => {
    tickPoolWrapup()
    await Promise.resolve()
    tickPoolWrapup()
    const [, , , callbacks, , options] = fakes.deliver.mock.calls[0] as [0, 0, 0, HandoffDeliveryCallbacks, 0, HandoffDeliveryOptions]
    await options.beforePaste!()
    expect(ownDraft('t', 'g', 0)).toBeUndefined()
    callbacks.pasted('not verified')
    expect(ownDraft('t', 'g', 0)).toBe('notice')
  })

  it('never arms a reattached pane before its conversation is known, and keeps its pool', async () => {
    const leaf = { type: 'leaf', id: 'a', terminalId: 't', agentId: pool.provider, poolId: pool.id, unverifiedSession: true }
    useAppStore.setState({ workspaces: [{ id: 'w', layout: leaf } as never] })
    tickPoolWrapup()
    await Promise.resolve()
    expect(fakes.arm).not.toHaveBeenCalled()
    useAppStore.getState().recordPaneSession('t', pool.provider, sessionId, 'g')
    expect(useAppStore.getState().workspaces[0].layout).toMatchObject({ poolId: pool.id, sessionId })
    tickPoolWrapup()
    expect(fakes.arm).toHaveBeenCalledOnce()
  })

  it('logs how the notice reached the agent', async () => {
    tickPoolWrapup()
    await Promise.resolve()
    tickPoolWrapup()
    const callbacks = fakes.deliver.mock.calls[0][3] as HandoffDeliveryCallbacks
    callbacks.delivered(Date.now())
    expect(rotation()).toMatchObject({ noticeVia: 'prompt' })
    expect(fakes.log).toHaveBeenLastCalledWith('t', 'notice-sent', { via: 'prompt' })
  })

  it.each(['reset', 'usage', 'session', 'spawn', 'deleted', 'nonmember', 'failed read', 'target gone'])(
    'disarms an undelivered notice on %s', async mode => {
      tickPoolWrapup()
      await Promise.resolve()
      tickPoolWrapup()
      expect(fakes.deliver).toHaveBeenCalledOnce()
      if (mode === 'reset') usage(95, Math.floor(Date.now() / 1000) - 1)
      if (mode === 'usage') usage(20)
      if (mode === 'session') pane('22222222-2222-4333-8444-555555555555')
      if (mode === 'spawn') fakes.spawn.mockReturnValue('g2')
      if (mode === 'deleted') useAccountPoolStore.setState({ pools: [] })
      if (mode === 'nonmember') useAccountPoolStore.setState({ pools: [{ ...pool, members: ['b'] }] })
      if (mode === 'failed read') useAccountPoolStore.setState({ loaded: false, error: 'error' })
      if (mode === 'target gone') useAccountPoolStore.setState({ pools: [{ ...pool, members: [null] }] })
      tickPoolWrapup()
      expect(fakes.disarm).toHaveBeenCalledWith('t')
      expect(fakes.cancel).toHaveBeenCalledOnce()
      expect(rotation()?.phase).not.toBe('preparing')
    }
  )

  it('revokes an outstanding arm even if the source recovers before the response', async () => {
    tickPoolWrapup()
    usage(20)
    tickPoolWrapup()
    usage(95)
    await Promise.resolve()
    await Promise.resolve()
    expect(fakes.disarm).toHaveBeenCalledWith('t')
    expect(rotation()?.phase).toBe('idle')
    expect(fakes.deliver).not.toHaveBeenCalled()
  })

  it('never arms an incomplete join and prunes it when the request disappears', () => {
    useAccountPoolStore.setState({ pools: [{ ...pool, members: ['b'] }] })
    usePendingSwitchStore.setState({ byId: { t: { source: 'user', joinPoolId: 'p', to: 'b' } as never } })
    tickPoolWrapup()
    expect(useAppStore.getState().workspaces[0].layout).toMatchObject({ poolId: 'p' })
    usePendingSwitchStore.setState({ byId: {} })
    tickPoolWrapup()
    expect(useAppStore.getState().workspaces[0].layout).not.toMatchObject({ poolId: 'p' })
    expect(fakes.arm).not.toHaveBeenCalled()
  })
})
