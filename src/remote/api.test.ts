import { test, expect, vi, beforeEach } from 'vitest'
import { useAppStore } from '@/store/app-store'

type WorkspaceListener = Parameters<typeof useAppStore.subscribe>[0]
const mock = vi.hoisted(() => ({
  generation: 'run1',
  write: vi.fn(),
  alive: true,
  reset: vi.fn(),
  open: vi.fn(),
  session: '',
  agent: 'codex',
  account: 'private',
  question: '',
  since: 0,
  working: false,
  aliveCheck: vi.fn(),
  // The subscription outlives Vitest's per-test mock call history.
  listeners: new Set<WorkspaceListener>(),
  read: vi.fn(),
}))
vi.mock('@/store/app-store', () => ({
  useAppStore: {
    subscribe: (listener: WorkspaceListener) => {
      mock.listeners.add(listener)
      return () => mock.listeners.delete(listener)
    },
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
            accountId: mock.account,
            resumeSessionId: mock.session,
            agentId: mock.agent,
          },
        },
      ],
    }),
  },
}))
vi.mock('@/store/agent-state-store', () => ({
  useAgentStateStore: {
    getState: () => ({
      byId: { secret: { state: mock.question ? 'blocked' : mock.working ? 'working' : 'idle', sinceMs: mock.since } },
    }),
  },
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
  getTerminalAgentId: () => mock.agent,
  remoteQuestion: () => mock.question,
  readScreenText: () => 'visible',
  getTerminalDraftInfo: () => ({ bracketed: true }),
  paneHasPromptDraft: () => false,
}))
vi.mock('@/tauri/terminal', () => ({
  isTerminalAgentAlive: mock.aliveCheck,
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
async function currentPane() {
  const data = await execute({ id: 'list', op: 'workspace.list' }, () => true)
  return data.workspaces![0].panes[0]
}
async function generation() {
  return (await currentPane()).generation!
}
beforeEach(async () => {
  mock.agent = 'codex'
  mock.account = 'private'
  mock.question = ''
  mock.since = 0
  mock.working = false
  mock.aliveCheck.mockReset().mockImplementation(async () => mock.alive)
  mock.generation = 'run1'
  mock.alive = true
  mock.session = ''
  mock.open.mockReset()
  mock.reset.mockReset()
  typing.getState().clearTyping('secret')
  mock.write.mockReset()
  request.generation = await generation()
})
test('never publishes terminal, path or account secrets', async () => {
  const data = await execute({ id: 'a', op: 'workspace.list' }, () => true)
  expect(JSON.stringify(data)).not.toMatch(/secret|private|run1/)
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
  request.generation = await generation()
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

test.each(['session', 'account', 'agent'] as const)('rejects stale %s on the same spawn', async (field) => {
  expect(await generation()).toBe(request.generation)
  mock[field] = field === 'agent' ? 'claude-code' : 'changed'
  for (const op of ['prompt.send', 'pane.read', 'pane.close', 'pane.create'] as const)
    await expect(execute({ ...request, op }, () => true)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
  expect(await generation()).not.toBe(request.generation)
  const fresh = { ...request, generation: await generation() }
  await execute(fresh, () => true)
  expect(mock.write).toHaveBeenLastCalledWith('secret', 'run1', '\r')
})
test('drops transcript read across a same-spawn account change', async () => {
  mock.session = 'first'
  const q = { ...request, op: 'thread.get' as const, generation: await generation() }
  mock.read.mockImplementationOnce(async () => {
    mock.account = 'second'
    return ['version', { found: true, truncated: false, messages: [] }]
  })
  await expect(execute(q, () => true, {})).rejects.toThrow()
})
test('answer requires the original blocked interval and unchanged selection after liveness check', async () => {
  mock.question = 'Option A'
  const q = { ...request, op: 'agent.answer' as const, action: (await currentPane()).action, text: mock.question }
  mock.since++
  await expect(execute(q, () => true)).rejects.toThrow()
  q.action = (await currentPane()).action
  mock.aliveCheck.mockImplementationOnce(async () => {
    mock.question = 'Option B'
    return true
  })
  await expect(execute(q, () => true)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
})

test('switching away and back between polls invalidates the first handle', async () => {
  const original = useAppStore.getState()
  mock.session = 'other'
  const other = useAppStore.getState()
  for (const update of mock.listeners) update(other, original)
  mock.session = ''
  for (const update of mock.listeners) update(useAppStore.getState(), other)
  await expect(execute(request, () => true)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
})

test('one question handle cannot confirm twice before a redraw', async () => {
  mock.question = 'Option A'
  const q = { ...request, op: 'agent.answer' as const, action: (await currentPane()).action, text: mock.question }
  await execute(q, () => true)
  await expect(execute(q, () => true)).rejects.toThrow()
  expect(mock.write).toHaveBeenCalledTimes(1)
})

test('uncertain Enter stays consumed after refresh until a new blocked interval', async () => {
  mock.question = 'Option A'
  const q = { ...request, op: 'agent.answer' as const, action: (await currentPane()).action, text: mock.question }
  mock.write.mockRejectedValueOnce(Error('timeout'))
  await expect(execute(q, () => true)).rejects.toThrow()
  mock.question += '\nStatus updated after resize'
  const refreshed = await currentPane()
  expect(refreshed.question).toBeUndefined()
  expect(refreshed.action).toBeUndefined()
  await expect(execute({ ...q, action: refreshed.action }, () => true)).rejects.toThrow()
  expect(mock.write).toHaveBeenCalledTimes(1)
  mock.since++
  const next = await currentPane()
  expect(next.question).toBe(mock.question)
  await execute({ ...q, text: mock.question, action: next.action }, () => true)
  expect(mock.write).toHaveBeenCalledTimes(2)
})

test('interrupt is bound to the observed working interval without rotating conversation identity', async () => {
  mock.working = true
  const q = { ...request, op: 'agent.interrupt' as const, action: (await currentPane()).action }
  mock.since++
  await expect(execute(q, () => true)).rejects.toThrow()
  q.action = (await currentPane()).action
  mock.aliveCheck.mockImplementationOnce(async () => {
    mock.since++
    return true
  })
  await expect(execute(q, () => true)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
  const next = await currentPane()
  expect(next.generation).toBe(request.generation)
  await execute({ ...q, action: next.action }, () => true)
  expect(mock.write).toHaveBeenCalledWith('secret', 'run1', '\x03')
})

test('a stale action cannot confirm a different highlight even with updated screen text', async () => {
  mock.question = '> 1. Yes\n  2. No'
  const action = (await currentPane()).action
  mock.question = '  1. Yes\n> 2. No'
  const q = { ...request, op: 'agent.answer' as const, action, text: mock.question }
  await expect(execute(q, () => true)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
  expect((await currentPane()).action).not.toBe(action)
})
