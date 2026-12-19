import { test, expect, vi, beforeEach } from 'vitest'
const mock = vi.hoisted(() => ({ generation: 'run1', rev: 1, write: vi.fn(), alive: true }))
vi.mock('@/store/app-store', () => ({
  useAppStore: {
    getState: () => ({
      workspaces: [
        {
          id: 'one',
          name: 'Example',
          cwd: 'private path',
          layout: { type: 'leaf', id: 'pane', terminalId: 'secret', accountId: 'private', agentId: 'codex' },
        },
      ],
    }),
  },
}))
vi.mock('@/store/agent-state-store', () => ({
  useAgentStateStore: { getState: () => ({ byId: { secret: { state: 'idle' } } }) },
}))
vi.mock('@/store/saved-workspaces-store', () => ({
  useSavedWorkspacesStore: { getState: () => ({ entries: [] }) },
}))
vi.mock('@/store/terminal-typing-store', () => ({
  useTerminalTypingStore: { getState: () => ({ dirty: {}, inputRev: { secret: mock.rev } }) },
}))
vi.mock('@/lib/terminal-registry', () => ({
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
  mock.rev = 1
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
    mock.rev++
  })
  await expect(execute(request, () => true)).rejects.toThrow()
  expect(mock.write).toHaveBeenCalledTimes(1)
})
