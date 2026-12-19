import { test, expect, vi, beforeEach } from 'vitest'
const mock = vi.hoisted(() => ({
  generation: 'run1',
  write: vi.fn(),
  alive: true,
  reset: vi.fn(),
  open: vi.fn(),
  session: '',
  read: vi.fn(),
}))
vi.mock('@/store/app-store', () => ({
  useAppStore: {
    getState: () => ({
      workspaces: [
        {
          id: 'one',
          name: 'Example',
          cwd: 'private path',
          layout: {
            type: 'leaf',
            id: 'pane',
            terminalId: 'secret',
            accountId: 'private',
            resumeSessionId: mock.session,
            agentId: 'codex',
          },
        },
      ],
    }),
  },
}))
vi.mock('@/store/agent-state-store', () => ({
  useAgentStateStore: { getState: () => ({ byId: { secret: { state: 'idle' } } }) },
}))
vi.mock('@/store/saved-workspaces-store', () => {
  const layout = {
    type: 'split',
    children: [
      { type: 'leaf', agentId: 'codex', sessionId: 'first' },
      { type: 'leaf', agentId: 'codex', sessionId: 'second' },
    ],
  }
  const state = { entries: [{ id: 'saved', updatedAt: 1, layout }], open: mock.open }
  return { useSavedWorkspacesStore: { getState: () => state } }
})
vi.mock('@/tauri/remote', () => ({ remoteThreadUpdate: mock.read }))
vi.mock('@/tauri/sessions', () => ({ readAgentThread: mock.read }))
import { useTerminalTypingStore as typing } from '@/store/terminal-typing-store'
vi.mock('@/lib/terminal-registry', () => ({
  resetTerminalInputSegment: mock.reset,
  getTerminalSpawnId: () => mock.generation,
  getTerminalAgentId: () => 'codex',
  getTerminalDraftInfo: () => ({ bracketed: true }),
  paneHasPromptDraft: () => false,
}))
vi.mock('@/tauri/terminal', () => ({
  isTerminalAgentAlive: async () => mock.alive,
  writeTerminalChecked: mock.write,
}))
import { execute } from './api'
const request = {
  id: 'a',
  op: 'prompt.send' as const,
  workspaceId: 'one',
  paneId: 'pane',
  generation: 'run1',
  text: 'Hi\x1b[201~',
}
beforeEach(() => {
  mock.generation = 'run1'
  mock.alive = true
  mock.session = ''
  mock.open.mockReset()
  mock.reset.mockReset()
  typing.getState().clearTyping('secret')
  mock.write.mockReset()
})
test('never publishes terminal, path or account secrets', async () => {
  const data = await execute({ id: 'a', op: 'workspace.list' }, () => true)
  expect(JSON.stringify(data)).not.toMatch(/secret|private/)
})
test('invalid targets, disconnected phone and plain shell fail closed', async () => {
  await expect(execute({ ...request, generation: 'old' }, () => true)).rejects.toThrow()
  await expect(execute({ ...request, workspaceId: 'other' }, () => true)).rejects.toThrow()
  await expect(execute(request, () => false)).rejects.toThrow()
  mock.alive = false
  await expect(execute(request, () => true)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
})
test('rechecks generation before separate submit and sanitizes escapes', async () => {
  mock.write.mockImplementationOnce(() => {
    mock.generation = 'run2'
  })
  await expect(execute(request, () => true)).rejects.toThrow()
  expect(mock.write.mock.calls).toEqual([['secret', 'run1', '\x1b[200~Hi<ESC>[201~\x1b[201~']])
})
test('desktop typing cancels automatic submit', async () => {
  mock.write.mockImplementationOnce(() => {
    typing.getState().noteInput('secret', 'a')
  })
  await expect(execute(request, () => true)).rejects.toThrow()
  expect(mock.write).toHaveBeenCalledTimes(1)
})

test('interrupted Codex paste remains protected against a second remote prompt', async () => {
  let connected = true
  mock.write.mockImplementationOnce(() => {
    expect(mock.reset).toHaveBeenCalledWith('secret')
    expect(typing.getState().dirty.secret).toBe(true)
    connected = false
  })
  await expect(execute(request, () => connected)).rejects.toThrow()
  await expect(execute(request, () => true)).rejects.toThrow()
  expect(mock.write).toHaveBeenCalledTimes(1)
})
test('submit clears only its own unchanged draft', async () => {
  await execute(request, () => true)
  expect(typing.getState().dirty.secret).toBeFalsy()
  mock.write.mockResolvedValueOnce(undefined).mockImplementationOnce(() => {
    typing.getState().noteInput('secret', 'x')
  })
  await execute(request, () => true)
  expect(typing.getState().dirty.secret).toBe(true)
})
test('restore checks every saved session before opening and again after inspection', async () => {
  const q = { id: 'r', op: 'workspace.restore' as const, workspaceId: 'saved' }
  mock.session = 'second'
  await expect(execute(q, () => true)).rejects.toThrow()
  expect(mock.open).not.toHaveBeenCalled()
  mock.session = ''
  let active = true
  await expect(execute(q, () => active)).rejects.toThrow()
  const check = mock.open.mock.calls[0][1]
  expect(check()).toBe(true)
  active = false
  expect(check()).toBe(false)
  active = true
  mock.session = 'first'
  expect(check()).toBe(false)
})
test('watch read failure returns a safe pane error and resets the cursor for recovery', async () => {
  mock.session = 'first'
  mock.read.mockRejectedValueOnce(Error('private path'))
  const cursor = { version: 'old' }
  const q = { ...request, op: 'thread.get' as const, id: 'content' }
  const response = await execute(q, () => true, cursor)
  expect(response.target).toBe('one/pane')
  expect(response.error).toBeTruthy()
  expect(response.error).not.toContain('private')
  expect(cursor.version).toBeUndefined()
  expect((await execute({ id: 'a', op: 'workspace.list' }, () => true)).workspaces).toHaveLength(2)
})
