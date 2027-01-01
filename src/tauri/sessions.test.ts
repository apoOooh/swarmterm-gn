import { beforeEach, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { transferAgentSession } from './sessions'

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
  Channel: class { onmessage?: (ticket: string) => void },
}))

beforeEach(() => { vi.mocked(invoke).mockReset() })

it.each(['new command', 'lost permission', 'permitted'])('rechecks background work on staged transfer with %s', async state => {
  const request = vi.mocked(invoke)
  let valid = true
  request.mockImplementation(async (op, args) => {
    if (op === 'confirm_session_transfer') return undefined
    const channel = (args as { ready: { onmessage: (ticket: string) => Promise<void> } }).ready
    await channel.onmessage('staged')
    return true
  })
  await transferAgentSession('claude-code', 's', 'a', 'b', undefined, 'C:/project', {
    poolId: 'p', joining: false,
    checkBackground: async () => { valid = state !== 'lost permission'; return state !== 'new command' },
    canCommit: () => valid,
  })
  expect(request).toHaveBeenLastCalledWith('confirm_session_transfer', { ticket: 'staged', allowed: state === 'permitted' })
})

it.each(['approved', 'cancelled', 'failed'] as const)('answers only the staged session request when %s', async decision => {
  const request = vi.mocked(invoke)
  const expectedPool = { id: 'p', provider: 'claude-code' as const, name: 'Work', members: ['a', 'b'],
    threshold: 94, whenExhausted: 'notify' as const }
  let ready = false
  request.mockImplementation(async (op, args) => {
    if (op === 'confirm_session_transfer') return undefined
    expect(op).toBe('transfer_agent_session')
    expect((args as { request: unknown }).request).toMatchObject({ poolId: 'p', joining: false, expectedPool, fromIdentity: 'a1', toIdentity: 'b1',
      fromAccountId: 'a', toAccountId: 'b', agentId: 'claude-code', sessionId: 's', cwd: 'C:/project' })
    ready = true
    const channel = (args as { ready: { onmessage: (ticket: string) => void } }).ready
    channel.onmessage('one-shot')
    return decision === 'approved'
  })
  const check = vi.fn(() => {
    expect(ready).toBe(true)
    if (decision === 'failed') throw new Error('pane gone')
    return decision === 'approved'
  })
  await transferAgentSession('claude-code', 's', 'a', 'b', undefined, 'C:/project', {
    poolId: 'p', joining: false, binding: { expectedPool, fromIdentity: 'a1', toIdentity: 'b1' }, canCommit: check,
  })
  expect(check).toHaveBeenCalledOnce()
  expect(request).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenLastCalledWith('confirm_session_transfer', { ticket: 'one-shot', allowed: decision === 'approved' })
})
