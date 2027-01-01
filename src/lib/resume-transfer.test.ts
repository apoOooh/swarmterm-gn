import { beforeEach, expect, it, vi } from 'vitest'
import type { TransferGuard } from './account-switch'
import { transferResume } from './resume-transfer'

const io = vi.hoisted(() => {
  const statuses: Record<string, { identity: string; state: 'connected' }> = {}
  const state = {
    error: null, statuses, accounts: [{ id: 'pro', agentId: 'claude-code', configDir: '/accounts/pro' }],
    refreshStatus: async (agent: string, id?: string) =>
      (statuses[agent + ':' + (id ?? '')] = { state: 'connected' as const, identity: id ?? 'default' })
  }
  return { copy: vi.fn(), state }
})
vi.mock('@/store/agent-accounts-store', () => ({ useAgentAccountsStore: { getState: () => io.state } }))
vi.mock('@/tauri/sessions', () => ({ transferAgentSession: io.copy }))

const source = { agentId: 'claude-code', sessionId: 'synthetic', revision: 'original' }
beforeEach(() => {
  io.copy.mockReset()
  for (const key of Object.keys(io.state.statuses)) delete io.state.statuses[key]
})

it('copies only the selected source to the requested login', async () => {
  io.copy.mockResolvedValue(true)
  expect(await transferResume('/project', source, 'pro', () => true)).toBe(true)
  expect(io.copy).toHaveBeenCalledWith('claude-code', 'synthetic', undefined, 'pro',
    { from: null, to: '/accounts/pro' }, '/project', expect.objectContaining({ revision: 'original' }))
})

it.each(['scope', 'login', 'closed'])('withdraws transfer approval after %s changes', async mode => {
  let live = true
  io.copy.mockImplementation(async (...args) => {
    const guard = args[6] as TransferGuard
    if (mode === 'login') io.state.statuses['claude-code:pro'].identity = 'other'
    else live = false
    return guard.canCommit()
  })
  const valid = () => {
    if (!live && mode === 'closed') throw Error('Disconnected')
    return live
  }
  expect(await transferResume('/project', source, 'pro', valid)).toBe(false)
  expect(io.copy).toHaveBeenCalledOnce()
})

it('rejects a stale picker, missing account, identical destination and unverified source before copying', async () => {
  expect(await transferResume('/project', source, 'pro', () => false)).toBe(false)
  expect(await transferResume('/project', source, 'gone', () => true)).toBe(false)
  expect(await transferResume('/project', source, undefined, () => true)).toBe(false)
  expect(await transferResume('/project', { ...source, revision: '' }, 'pro', () => true)).toBe(false)
  expect(io.copy).not.toHaveBeenCalled()
})
