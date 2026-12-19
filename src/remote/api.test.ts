import { test, expect, vi, beforeEach, afterEach } from 'vitest'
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
  listRecent: vi.fn(),
  readRecent: vi.fn(),
  create: vi.fn(),
  detached: vi.fn(),
  mixed: false,
}))
function profilePane(accountId: string) {
  return { type: 'leaf', agentId: 'codex', accountId, id: accountId, terminalId: accountId }
}
vi.mock('@/store/app-store', () => ({
  useAppStore: {
    subscribe: (listener: WorkspaceListener) => {
      mock.listeners.add(listener)
      return () => mock.listeners.delete(listener)
    },
    getState: () => ({
      createWorkspace: mock.create,
      workspaces: [
        {
          id: 'one',
          name: 'Example',
          cwd: 'private path',
          layout: mock.mixed ? {
            type: 'split',
            children: [
              profilePane('alpha'),
              { type: 'split', children: [profilePane('beta'), profilePane('gamma')] },
            ],
          } : {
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
      { type: 'leaf', agentId: 'codex', sessionId: 'first', terminalId: 'host-1' },
      { type: 'leaf', agentId: 'codex', sessionId: 'second', cwd: 'private path' },
    ],
  }
  const state = { entries: [{ id: 'saved', updatedAt: 1, layout }], open: mock.open }
  return { useSavedWorkspacesStore: { getState: () => state } }
})
vi.mock('@/tauri/terminal-host', () => ({ getDetachedPanes: mock.detached }))
vi.mock('@/tauri/remote', () => ({
  remoteThreadUpdate: mock.read,
  remoteRecentSessions: mock.listRecent,
  remoteRecentThread: mock.readRecent,
}))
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
import { clearRecent, execute } from './api'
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
  mock.mixed = false
  mock.detached.mockReset().mockResolvedValue([])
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

const list = { id: 'list', op: 'session.list' as const, workspaceId: 'one' }
const recent = { sessionId: 'hidden-id', title: 'Planning', updatedAtMs: 99 }
const thread = { found: true, truncated: false, messages: [] }
let clock = 1000000
afterEach(() => {
  clearRecent()
  vi.restoreAllMocks()
})
async function listOne() {
  clock += 300000
  vi.spyOn(Date, 'now').mockImplementation(() => clock)
  mock.listRecent.mockResolvedValue([recent])
  mock.readRecent.mockResolvedValue(thread)
  const data = await execute(list, () => true)
  return { ...list, op: 'thread.get' as const, recentId: data.recent![0].id }
}
test('only explicit scoped lists scan, hide open sessions and private fields, and throttle refreshes', async () => {
  clock += 300000
  vi.spyOn(Date, 'now').mockImplementation(() => clock)
  mock.session = 'already-open'
  await execute({ id: 'all', op: 'session.list' }, () => true)
  await currentPane()
  await expect(execute(list, () => true, {})).rejects.toThrow()
  expect(mock.listRecent).not.toHaveBeenCalled()
  mock.listRecent.mockResolvedValue([recent, { ...recent, sessionId: mock.session }])
  const data = await execute(list, () => true)
  expect(data.recent).toEqual([{ id: expect.any(String), agent: 'codex', name: 'Planning', updatedAtMs: 99 }])
  expect(JSON.stringify(data)).not.toMatch(/hidden-id|private|already-open/)
  await expect(execute(list, () => true)).rejects.toThrow()
  expect(mock.listRecent).toHaveBeenCalledTimes(1)
  expect(mock.listRecent).toHaveBeenCalledWith('private path', 'codex', 'private')
})
test('preview and resume revalidate the exact desktop profile, consuming the handle on resume', async () => {
  const q = await listOne()
  expect((await execute(q, () => true)).page?.found).toBe(true)
  await execute({ ...q, op: 'session.resume' }, () => true)
  expect(mock.readRecent).toHaveBeenCalledTimes(2)
  expect(mock.readRecent).toHaveBeenCalledWith('private path', 'codex', 'hidden-id', 'private')
  expect(mock.create).toHaveBeenCalledWith({
    cwd: 'private path', background: true, terminalCount: 0, agentIds: [],
    resumePanes: [{ cwd: 'private path', sessionId: 'hidden-id', agentId: 'codex', accountId: 'private' }],
  })
  await expect(execute(q, () => true)).rejects.toThrow()
})
test.each(['disconnect', 'membership', 'opened', 'missing', 'expired'])('rejects stale recent resume: %s', async (reason) => {
  const q = await listOne()
  mock.readRecent.mockImplementationOnce(async () => {
    const before = useAppStore.getState()
    if (reason === 'disconnect') clearRecent()
    if (reason === 'membership') mock.account = 'other'
    if (reason === 'opened') mock.session = recent.sessionId
    if (reason === 'expired') clock += 300000
    for (const listener of mock.listeners) listener(useAppStore.getState(), before)
    mock.account = 'private'
    mock.session = ''
    return { ...thread, found: reason !== 'missing' }
  })
  await expect(execute({ ...q, op: 'session.resume' }, () => true)).rejects.toThrow()
  expect(mock.create).not.toHaveBeenCalled()
  await expect(execute(q, () => true)).rejects.toThrow()
})
test('watch, wrong workspace and forged IDs cannot request a recent transcript', async () => {
  const q = await listOne()
  await expect(execute(q, () => true, {})).rejects.toThrow()
  await expect(execute({ ...q, workspaceId: 'saved' }, () => true)).rejects.toThrow()
  await expect(execute({ ...q, recentId: 'hidden-id' }, () => true)).rejects.toThrow()
  expect(mock.readRecent).not.toHaveBeenCalled()
})

test('a profile swap during a scan cannot publish its results', async () => {
  clock += 300000
  vi.spyOn(Date, 'now').mockImplementation(() => clock)
  mock.listRecent.mockImplementationOnce(async () => {
    mock.account = 'other'
    return [recent]
  })
  await expect(execute(list, () => true)).rejects.toThrow()
})

test('recent list bounds results, redacts session identifiers in titles, and ignores unsupported panes', async () => {
  clock += 300000
  vi.spyOn(Date, 'now').mockImplementation(() => clock)
  mock.agent = 'terminal'
  expect((await execute(list, () => true)).recent).toEqual([])
  expect(mock.listRecent).not.toHaveBeenCalled()
  clock += 300000
  mock.agent = 'codex'
  mock.listRecent.mockResolvedValue(Array.from({ length: 50 }, (_, i) => ({
    ...recent, sessionId: 'private-id-' + i, title: 'private-id-' + i,
  })))
  const data = await execute(list, () => true)
  expect(data.recent).toHaveLength(40)
  expect(JSON.stringify(data)).not.toContain('private-id-')
})

test('surviving host pane after restart is neither listed nor resumed through its saved leaf', async () => {
  clock += 300000
  vi.spyOn(Date, 'now').mockImplementation(() => clock)
  mock.detached.mockResolvedValue([{ terminalId: 'host-1' }])
  mock.listRecent.mockResolvedValue([{ ...recent, sessionId: 'first' }])
  expect((await execute(list, () => true)).recent).toEqual([])
  const q = { id: 'r', op: 'session.resume' as const, workspaceId: 'saved', paneId: '1-0' }
  await expect(execute(q, () => true)).rejects.toThrow()
  expect(mock.create).not.toHaveBeenCalled()
})

test('resume rechecks detached panes after transcript validation', async () => {
  clock += 300000
  vi.spyOn(Date, 'now').mockImplementation(() => clock)
  mock.listRecent.mockResolvedValue([{ ...recent, sessionId: 'first' }])
  const recentId = (await execute(list, () => true)).recent![0].id
  mock.readRecent.mockImplementationOnce(async () => {
    mock.detached.mockResolvedValue([{ terminalId: 'host-1' }])
    return thread
  })
  await expect(execute({ ...list, op: 'session.resume', recentId }, () => true)).rejects.toThrow()
  expect(mock.create).not.toHaveBeenCalled()
})

test('missing history in one profile leaves distinct transferred copies available', async () => {
  clock += 300000
  vi.spyOn(Date, 'now').mockImplementation(() => clock)
  mock.mixed = true
  mock.listRecent.mockRejectedValueOnce(Error('missing'))
    .mockResolvedValueOnce([{ ...recent, title: 'Earlier', updatedAtMs: 1 }])
    .mockResolvedValueOnce([{ ...recent, title: 'Later', updatedAtMs: 2 }])
  const rows = (await execute(list, () => true)).recent!
  expect(rows.map((row) => row.name)).toEqual(['Later', 'Earlier'])
  expect(rows[0].id).not.toBe(rows[1].id)
  expect(JSON.stringify(rows)).not.toMatch(/alpha|beta|gamma|hidden-id/)
  mock.readRecent.mockResolvedValue(thread)
  for (const row of rows) await execute({ ...list, op: 'thread.get', recentId: row.id }, () => true)
  expect(mock.readRecent.mock.calls.map((args) => args[3])).toEqual(['gamma', 'beta'])
})

test.each(['host-1', 'no-snapshot'])('host scope overrides missing or stale session metadata: %s', async (terminalId) => {
  clock += 300000
  vi.spyOn(Date, 'now').mockImplementation(() => clock)
  mock.detached.mockResolvedValue([{ terminalId, cwd: 'PRIVATE PATH/', meta: { agentId: 'codex' } }])
  mock.listRecent.mockResolvedValue([{ ...recent, sessionId: 'second' }])
  expect((await execute(list, () => true)).recent).toEqual([])
  const q = { id: 'r', op: 'session.resume' as const, workspaceId: 'saved', paneId: '1-1' }
  await expect(execute(q, () => true)).rejects.toThrow()
  expect(mock.create).not.toHaveBeenCalled()
})

test('detached agent scope is rechecked on resume and does not hide unrelated folders or agents', async () => {
  mock.detached.mockResolvedValue([
    { terminalId: 'x', cwd: 'other', meta: { agentId: 'codex' } },
    { terminalId: 'y', cwd: 'private path', meta: { agentId: 'claude-code' } },
  ])
  const q = await listOne()
  mock.detached.mockResolvedValue([{ terminalId: 'host-1', cwd: 'private path', meta: { agentId: 'codex' } }])
  await expect(execute({ ...q, op: 'session.resume' }, () => true)).rejects.toThrow()
  expect(mock.create).not.toHaveBeenCalled()
})
