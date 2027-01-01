import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { Terminal } from '@xterm/headless'
import { useBootPanes } from '@/lib/boot-panes'
import { readRemoteScreen } from '@/lib/terminal-screen'
import { useMediaStore } from '@/store/media-store'
import { checkDetectedMedia, readRemoteImage, readRemoteMediaChunk } from '@/tauri/files'
import { MEDIA_CHUNK_BYTES, MEDIA_SMALL_CHUNK_BYTES } from './protocol'
import { questionScreen, questionResult } from '@/lib/question-screen'
import { workspaceGeneration } from './close'
import { useAppStore, type Workspace } from '@/store/app-store'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { accountUsageKey } from '@/lib/account-usage'
import { runSwitch, type SwitchDeps } from '@/lib/account-switch-runner'
import { useAgentAvailabilityStore } from '@/store/agent-availability-store'
import { useAccountPoolStore } from '@/store/account-pool-store'
import type { AccountPool } from '@/tauri/accounts'
import { usePolicyStore } from '@/store/policy-store'
import { usePoolRotationStore } from '@/store/pool-rotation-store'
import { useSavedWorkspacesStore } from '@/store/saved-workspaces-store'
import { useTerminalTitleStore } from '@/store/terminal-title-store'
import { useSubagentStore } from '@/store/subagent-store'
import { SUBAGENT_STALE_MS } from '@/lib/subagent-count'
import { paneLayoutFor, splitLeaf, type LeafNode } from '@/lib/layout-tree'
import { BLOCKED_FIELD_MS } from '@/lib/agent-state/hook-signal'
import { evaluateManifest } from '@/lib/agent-state/engine'
import { codexManifest } from '@/lib/agent-state/manifests/codex'
import { beforeDialog, heldScreen, isClaudeLoginCode, remoteInput, remoteMenu, type HeldScreen, type RemoteInput, type RemoteMenu, type RemoteScreen } from '@/lib/remote-input'
import { MAX_PANES, MAX_PROMPT_LENGTH, MAX_WORKSPACE_NAME_LENGTH, MAX_WORKSPACES } from './protocol'

type WorkspaceListener = Parameters<typeof useAppStore.subscribe>[0]
type States = { byId: Record<string, { state: string; sinceMs: number }> }
type StateListener = (next: States, prev: States) => void
const mock = vi.hoisted(() => ({
  stateListeners: new Set<StateListener>(),
  menu: undefined as RemoteMenu | undefined,
  held: undefined as HeldScreen | undefined,
  questions: 0,
  /** When a hook reported an approval. */
  requestedAt: undefined as number | undefined,
  /** It is still open. */
  requested: false,
  /** The CLI ignores Enter. */
  stuck: false,
  model: undefined as { name: string; effort?: string } | undefined,
  commands: vi.fn(),
  transcript: vi.fn(),
  usage: vi.fn(),
  bound: 'private-id',
  switch: vi.fn(),
  confirmSwitch: vi.fn(),
  cancel: vi.fn(),
  pool: vi.fn(),
  generation: 'run1',
  terminalGeneration: 1 as number | undefined,
  write: vi.fn(),
  drawn: vi.fn(),
  alive: true,
  reset: vi.fn(),
  open: vi.fn(),
  session: '',
  preview: undefined as { spawn: string; id: string } | undefined,
  agent: 'codex',
  account: 'private',
  question: '',
  view: undefined as RemoteScreen | undefined,
  since: 0,
  state: 'idle',
  aliveCheck: vi.fn(),
  // The subscription outlives Vitest's per-test mock call history.
  listeners: new Set<WorkspaceListener>(),
  read: vi.fn(),
  tree: vi.fn(),
  tool: vi.fn(),
  recentTool: vi.fn(),
  titles: vi.fn(),
  listRecent: vi.fn(),
  listCatalog: vi.fn(),
  verifyResume: vi.fn(),
  verifyCopy: vi.fn(),
  transferResume: vi.fn(),
  readRecent: vi.fn(),
  create: vi.fn(),
  resumePane: vi.fn(),
  inspect: vi.fn(),
  workspaces: undefined as Workspace[] | undefined,
  rename: vi.fn(),
  split: vi.fn(),
  closeWorkspace: vi.fn(),
  closePane: vi.fn(),
  screen: vi.fn(),
  bracketed: true,
  composing: false,
  draft: false,
  detached: vi.fn(),
  mixed: false,
  continues: undefined as 'pick' | 'last' | undefined,
}))
/** A CLI that shows what was pasted and empties its field on Enter. Tests
 * with a view draw their own screens up to that Enter. */
function liveInput(pasted?: string): RemoteInput {
  const written = mock.write.mock.calls.map(call => String(call[2]))
  const field = (text: string): RemoteInput =>
    ({ input: 'message', steps: 0, cols: 80, context: '›', composer: { empty: !text, text } })
  if (written.at(-1) === '\r' && !mock.stuck && !mock.menu && !mock.held && !mock.draft && !mock.question) return field('')
  if (mock.view) return remoteInput(mock.agent, mock.view, pasted)
  if (mock.question || mock.held || !['idle', 'working'].includes(mock.state))
    return { input: 'wait', steps: 0, cols: 80, context: '', question: mock.question || undefined }
  return field(written.reduce((text, data) => {
    const paste = data.split('\x1b[200~')[1]
    if (paste !== undefined) return text + paste.replace(/\x1b\[201~$/, '')
    return data === '\x15' || (data === '\r' && !mock.stuck) ? '' : text
  }, mock.draft ? 'typed on the PC' : ''))
}
function requestedAt() {
  return mock.requested || Date.now() - (mock.requestedAt ?? -Infinity) < BLOCKED_FIELD_MS ? mock.requestedAt : undefined
}
function profilePane(accountId: string) {
  return { type: 'leaf', agentId: 'codex', accountId, id: accountId, terminalId: accountId }
}
vi.mock('@/store/app-store', async (importOriginal) => ({
  visibleLeaves: (await importOriginal<typeof import('@/store/app-store')>()).visibleLeaves,
  useAppStore: {
    subscribe: (listener: WorkspaceListener) => {
      mock.listeners.add(listener)
      return () => mock.listeners.delete(listener)
    },
    getState: () => ({
      setPanePool: mock.pool,
      createWorkspace: mock.create,
      resumePaneSession: mock.resumePane,
      renameWorkspace: mock.rename,
      splitPane: mock.split,
      closeWorkspace: mock.closeWorkspace,
      closePane: mock.closePane,
      workspaces: mock.workspaces ?? [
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
            reportedThread: mock.preview,
            unverifiedSession: !!mock.preview,
            continueSession: mock.continues,
            agentId: mock.agent,
          },
        },
      ],
    }),
  },
}))
vi.mock('@/store/agent-state-store', () => ({
  useAgentStateStore: {
    subscribe: (listener: StateListener) => {
      mock.stateListeners.add(listener)
      return () => mock.stateListeners.delete(listener)
    },
    getState: () => ({
      byId: { secret: { state: mock.question ? 'blocked' : mock.state, sinceMs: mock.since } },
    }),
  },
}))
vi.mock('@/store/saved-workspaces-store', () => {
  const layout = {
    type: 'split',
    children: [
      { type: 'leaf', agentId: 'codex', sessionId: 'first', terminalId: 'host-1' },
      { type: 'leaf', agentId: 'codex', sessionId: 'second', cwd: 'private path', accountId: 'private saved' },
    ],
  }
  const state = { entries: [{ id: 'saved', updatedAt: 1, layout }], open: mock.open }
  return { useSavedWorkspacesStore: { getState: () => state } }
})
vi.mock('@/tauri/terminal-host', () => ({ getDetachedPanes: mock.detached }))
vi.mock('@/tauri/remote-titles', () => ({ remoteSessionTitles: mock.titles }))
vi.mock('@/tauri/remote', () => ({
  remoteThreadUpdate: mock.read,
  remoteAgentTree: mock.tree,
  remoteToolDetail: mock.tool,
  remoteRecentToolDetail: mock.recentTool,
  remoteRecentSessions: async (...args: unknown[]) => {
    const rows = await mock.listRecent(...args)
    return Array.isArray(rows) ? { sessions: rows, omitted: [], partial: false } : rows
  },
  remoteRecentThread: mock.readRecent,
}))
vi.mock('@/tauri/remote-commands', () => ({ remoteCommands: mock.commands, remoteModel: mock.transcript, remoteCodexUsage: mock.usage }))
vi.mock('@/tauri/sessions', () => ({
  inspectSavedWorkspace: mock.inspect, listResumeCatalog: mock.listCatalog,
  verifyResumeSession: mock.verifyResume, verifyResumeCopy: mock.verifyCopy,
}))
vi.mock('@/lib/resume-transfer', () => ({ transferResume: mock.transferResume }))
import { sleep } from './clock'
import { automationInputRevision, automationInputSource, useTerminalTypingStore as typing } from '@/store/terminal-typing-store'
// The waits of a send must not use the page's own timers, see clock.ts.
vi.mock('./clock', async (importOriginal) => {
  const clock = await importOriginal<typeof import('./clock')>()
  return { ...clock, sleep: vi.fn(clock.sleep) }
})
vi.mock('@/lib/terminal-registry', () => ({
  isTerminalMounted: () => true,
  paneHasPromptDraft: () => mock.draft,
  resetTerminalInputSegment: mock.reset,
  getTerminalStartedAt: () => Date.now() - 60000,
  getTerminalSpawnId: () => mock.generation,
  getTerminalGeneration: () => mock.terminalGeneration,
  getTerminalStatus: () => ({ kind: mock.alive ? 'running' : 'exited' }),
  getTerminalAgentId: () => mock.agent,
  getTerminalAccountId: () => mock.bound,
  getRemoteInput: (_: string, pasted?: string) => beforeDialog(liveInput(pasted), mock.requestedAt, Date.now()),
  getRemoteQuestions: () => mock.questions,
  getQuestionScreen: (_: string, pasted?: string) => mock.view && questionScreen(mock.agent, mock.view, pasted),
  getQuestionResult: (_: string, initial: Parameters<typeof questionResult>[1], labels: string[], batch?: { question: string; labels: string[] }[]) =>
    !!mock.view && questionResult(mock.view.rows, initial, labels, batch),
  manualSelection: () => mock.menu?.view,
  readScreenText: mock.screen,
  outputBoundary: () => 99,
  readScrollback: (_: string, offset: number) => offset !== 99 ? undefined : { scrollback: 'older', olderOutput: 7 },
  getRemoteScreen: () => mock.view && !mock.menu && !mock.held ? {
    codeEntry: mock.agent === 'claude-code' && !mock.requested && isClaudeLoginCode(mock.view),
    menu: heldScreen(mock.agent, mock.view) && remoteMenu(mock.agent, mock.view),
    model: mock.model, held: heldScreen(mock.agent, mock.view, mock.requested), requestedAt: requestedAt(),
  } : ({
    requestedAt: requestedAt(),
    pages: mock.held?.view === 'clipped',
    menu: mock.menu, model: mock.model, held: mock.held ?? (mock.menu && { kind: 'dialog', view: mock.menu.view }),
  }),
  getTerminalDraftInfo: () => ({ bracketed: mock.bracketed, composing: mock.composing }),
  terminalDrawn: mock.drawn,
}))
vi.mock('@/tauri/terminal', () => ({
  terminalBackgroundWork: async () => '',
  isTerminalAgentAlive: mock.aliveCheck,
  writeTerminalChecked: mock.write,
}))
vi.mock('@/components/TerminalPane/account-switch-runtime', () => ({
  requestAccountSwitch: mock.switch, cancelAccountSwitch: mock.cancel, confirmRemoteSwitch: mock.confirmSwitch,
}))
import { usePendingSwitchStore } from '@/store/pending-switch-store'
import { useAccountUsageStore } from '@/store/account-usage-store'
import { clearPeerCatalogs, execute, noticeFor } from './api'
import { reason } from './reason'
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
test('notification references survive reconnect but never a replacement process', async () => {
  const pane = await currentPane()
  const notice = noticeFor('secret')
  expect(notice).toMatch(/^[a-f0-9]{64}$/)
  expect(notice).toBe(pane.notice)
  expect(notice).not.toBe(pane.generation)
  clearPeerCatalogs({ keepSavedChats: true })
  expect((await currentPane()).notice).toBe(notice)
  mock.generation = 'run2'
  expect((await currentPane()).notice).not.toBe(notice)
})

async function generation() {
  return (await currentPane()).generation!
}
test('form commands reject foreign payloads, stale tokens and unnegotiated views', async () => {
  const { generation, action } = await currentPane()
  const command = {
    ...request, text: undefined, op: 'question.submit' as const, generation, action, agent: mock.agent,
    formToken: 'stale', confirmed: true, answer: { ids: ['1'] },
  }
  const { text: _text, ...valid } = command
  for (const q of [valid, { ...valid, text: 'wrong' }, { ...valid, op: 'prompt.send' as const, text: 'wrong' },
    { ...valid, op: 'question.open' as const }, { ...request, generation, forms: true as const }])
    await expect(execute(q, () => true)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
})

const stored = new Map<string, string>()
beforeEach(async () => {
  stored.clear()
  // Per test: some restore every global afterwards.
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value),
  })
  useAccountPoolStore.setState({ loaded: true, pools: [], blocks: {}, error: null, refresh: vi.fn(async () => {}), refreshPoolStatuses: vi.fn(async () => {}) })
  useAgentAccountsStore.setState({
    accounts: [{ id: 'private-id', name: 'Work', agentId: 'codex', configDir: 'private-dir' }],
    refresh: vi.fn(async () => {}),
    statuses: {},
    refreshStatus: async (agent, account, live) => {
      if (live) throw Error('unexpected live usage request')
      const key = accountUsageKey(agent, account)
      const status = { state: 'connected' as const, identity: 'fixture:' + key }
      useAgentAccountsStore.setState(s => ({ statuses: { ...s.statuses, [key]: status } }))
      return status
    },
  })
  useAgentAvailabilityStore.setState({ availability: {}, refresh: vi.fn(async () => {}) })
  mock.inspect.mockReset().mockResolvedValue({
    rootAvailable: true, panes: [{ directoryAvailable: true, accountAvailable: true }],
  })
  mock.menu = undefined
  mock.held = undefined
  mock.questions = 0
  mock.requestedAt = undefined
  mock.requested = false
  mock.stuck = false
  mock.model = undefined
  mock.drawn.mockReset().mockResolvedValue(undefined)
  mock.commands.mockReset().mockResolvedValue(null)
  mock.transcript.mockReset().mockResolvedValue(null)
  mock.workspaces = undefined
  mock.switch.mockReset()
  mock.confirmSwitch.mockReset().mockReturnValue(true)
  mock.cancel.mockReset()
  mock.pool.mockReset().mockReturnValue({ joined: true })
  mock.titles.mockReset().mockResolvedValue([])
  for (const action of [mock.create, mock.rename, mock.split, mock.closeWorkspace, mock.closePane, mock.read])
    action.mockReset()
  mock.screen.mockReset().mockReturnValue('visible')
  mock.bracketed = true
  mock.composing = false
  mock.draft = false
  mock.mixed = false
  mock.continues = undefined
  mock.detached.mockReset().mockResolvedValue([])
  mock.agent = 'codex'
  mock.account = 'private'
  mock.question = ''
  mock.view = undefined
  mock.since = 0
  mock.state = 'idle'
  mock.aliveCheck.mockReset().mockImplementation(async () => mock.alive)
  mock.generation = 'run1'
  mock.terminalGeneration = 1
  useSubagentStore.setState({ sessions: {}, byId: {} })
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
test('live subagents follow observed Claude hooks without changing the target or disclosing the session', async () => {
  mock.agent = 'claude-code'
  mock.session = 'private-session'
  const { layout } = snapshot()
  if (layout.type !== 'leaf') throw Error()
  const hooks = useSubagentStore.getState()
  hooks.noteSession('secret', mock.session)
  const start = () => hooks.note('secret', { generation: 1, edge: 'start' }, Date.now())
  start()
  start()
  // The launch preference alone cannot confirm the live session.
  expect((await currentPane()).subagents).toBeUndefined()
  layout.sessionId = mock.session
  const pane = await currentPane()
  expect(pane.subagents).toBe(2)
  expect(JSON.stringify(pane)).not.toMatch(/secret|private|run1/)
  hooks.note('secret', { generation: 1, edge: 'stop' }, Date.now())
  expect(await currentPane()).toMatchObject({ generation: pane.generation, subagents: 1 })
  hooks.note('secret', { generation: 1, edge: 'stop' }, Date.now())
  expect((await currentPane()).subagents).toBeUndefined()
})
test('live subagents never cross agents, generations or sessions and ignore stale or exited hooks', async () => {
  mock.agent = 'claude-code'
  const { layout } = snapshot()
  if (layout.type !== 'leaf') throw Error()
  layout.sessionId = 'private-session'
  const hooks = useSubagentStore.getState()
  const start = (at = Date.now()) => hooks.note('secret', { generation: 1, edge: 'start' }, at)
  const absent = async () => expect((await currentPane()).subagents).toBeUndefined()
  start()
  await absent()
  hooks.noteSession('secret', layout.sessionId)
  hooks.note('secret', { generation: 1, edge: 'stop' }, Date.now())
  start(Date.now() - SUBAGENT_STALE_MS)
  await absent()
  hooks.note('secret', { generation: 1, edge: 'stop' }, Date.now())
  start()
  layout.sessionId = 'other'
  await absent()
  layout.sessionId = 'private-session'
  mock.agent = 'codex'
  await absent()
  layout.agentId = 'codex'
  await absent()
  layout.agentId = 'claude-code'
  mock.agent = 'claude-code'
  mock.terminalGeneration = undefined
  await absent()
  mock.terminalGeneration = 2
  await absent()
  mock.terminalGeneration = 1
  mock.alive = false
  await absent()
  mock.alive = true
  mock.generation = ''
  await absent()
  mock.generation = 'run1'
  expect((await currentPane()).subagents).toBe(1)
  hooks.noteSession('secret', 'different')
  await absent()
})
test('conversation titles follow the desktop without exposing a session prefix or changing generation', async () => {
  mock.session = '01a29081-7c1d-4e0a-9b2f-1a2b3c4d5e6f'
  const { setTitle, clearTitle } = useTerminalTitleStore.getState()
  try {
    setTitle('secret', 'Review navigation')
    const pane = await currentPane()
    expect(pane.name).toBe('Review navigation')
    setTitle('secret', 'Implement shortcuts')
    expect(await currentPane()).toMatchObject({ name: 'Implement shortcuts', generation: pane.generation })
    clearTitle('secret')
    expect(await currentPane()).toMatchObject({ name: 'codex · 1', generation: pane.generation })
  } finally {
    clearTitle('secret')
  }
})
test('conversation titles ignore lookup fields supplied by a phone', async () => {
  const q = { id: 'list', op: 'workspace.list' as const, sessionId: '01a29081-7c1d-4e0a-9b2f-1a2b3c4d5e6f',
    cwd: 'C:/unrelated', accountId: 'unrelated', agent: 'claude-code' }
  await execute(q, () => true)
  expect(mock.titles).not.toHaveBeenCalled()
})
test.each(['disconnect', 'explicit name', 'before first poll'])(
  'conversation titles bind OSC to the original session across %s',
  async (gap) => {
    mock.session = '01a29081-7c1d-4e0a-9b2f-1a2b3c4d5e6f'
    const w = snapshot()
    if (w.layout.type !== 'leaf') throw Error()
    const { setTitle, clearTitle } = useTerminalTitleStore.getState()
    try {
      setTitle('secret', 'First conversation')
      if (gap === 'explicit name') w.layout.name = 'Pinned'
      if (gap !== 'before first poll') expect((await currentPane()).name).toBe(w.layout.name ?? 'First conversation')
      if (gap === 'disconnect') clearPeerCatalogs()
      const before = useAppStore.getState()
      const next = { ...w, layout: { ...w.layout, sessionId: '01a29081-7c1d-4e0a-9b2f-1a2b3c4d5e60' } }
      mock.workspaces = [next]
      for (const listener of mock.listeners) listener(useAppStore.getState(), before)
      if (gap === 'explicit name') {
        expect((await currentPane()).name).toBe('Pinned')
        delete next.layout.name
      }
      setTitle('secret', '◑ First conversation')
      expect((await currentPane()).name).toBe('codex · 1')
      setTitle('secret', 'Second conversation')
      expect((await currentPane()).name).toBe('Second conversation')
    } finally {
      clearTitle('secret')
    }
  },
)
test('conversation titles load saved and resumed rows together without waiting on I/O', async () => {
  const saved = useSavedWorkspacesStore.getState()
  const original = saved.entries
  const w = snapshot()
  mock.session = '01a29081-7c1d-4e0a-9b2f-1a2b3c4d5e6f'
  if (w.layout.type !== 'leaf') throw Error()
  w.layout.resumeSessionId = mock.session
  w.layout.cwd = 'private worktree'
  const sessionId = '01a29081-7c1d-4e0a-9b2f-1a2b3c4d5e60'
  saved.entries = [{ ...original[0], layout: {
    type: 'leaf', agentId: 'claude-code', shellId: 'powershell', cwd: 'private saved', sessionId,
    terminalId: 'secret', // A saved host key must never inherit an open pane's title.
  } }]
  let release!: (names: string[]) => void
  mock.titles.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  const list = () => execute({ id: 'list', op: 'workspace.list' }, () => true)
  try {
    useTerminalTitleStore.getState().setTitle('secret', 'Queued')
    const first = await list()
    expect(first.workspaces!.map(w => w.panes[0].name)).toEqual(['codex · 1', 'claude-code · 1'])
    expect(JSON.stringify(first)).not.toMatch(/01a29081|private/)
    expect(mock.titles).toHaveBeenCalledWith([
      { agentId: 'codex', accountId: 'private', sessionId: mock.session, cwd: 'private worktree' },
      { agentId: 'claude-code', sessionId, cwd: 'private saved' },
    ])
    await list()
    release(['Review navigation', 'Rework forms'])
    await Promise.resolve()
    const ready = await list()
    expect(ready.workspaces!.map(w => w.panes[0].name)).toEqual(['Review navigation', 'Rework forms'])
    expect(ready.workspaces![0].panes[0].generation).toBe(first.workspaces![0].panes[0].generation)
    expect(mock.titles).toHaveBeenCalledOnce()
    w.layout.name = 'My decision'
    useTerminalTitleStore.getState().setTitle('secret', 'Live label')
    expect((await list()).workspaces!.map(w => w.panes[0].name)).toEqual(['My decision', 'Rework forms'])
  } finally {
    saved.entries = original
    useTerminalTitleStore.getState().clearTitle('secret')
  }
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
// Store actions preserve object identity until a change is committed. Use a
// stable snapshot for operations that distinguish a no-op from an update.
function snapshot() {
  const [workspace] = useAppStore.getState().workspaces
  mock.workspaces = [workspace]
  return workspace
}

const connected = () => true
test('only a confirmed, current pre-login pane can move to the desktop', async () => {
  const sessionId = '01a50c20-b435-7012-a900-1a944890c006'
  mock.account = mock.bound = 'private-id'
  mock.resumePane.mockReset()
  mock.generation = 'worker-test'
  const { layout } = snapshot()
  if (layout.type !== 'leaf') throw Error()
  layout.sessionId = sessionId
  mock.inspect.mockResolvedValue({ rootAvailable: true, panes: [{ directoryAvailable: true, sessionAvailable: true }] })
  expect((await currentPane()).beforeSignIn).toBeUndefined()
  useBootPanes.setState({ spawns: new Map([['secret', mock.generation]]) })
  try {
    const pane = await currentPane()
    expect(pane.beforeSignIn).toBe(true)
    expect(pane.resumeHere).toBeTruthy()
    const q = { id: 'm', op: 'pane.desktop' as const, workspaceId: 'one', paneId: pane.id,
      generation: pane.generation, action: pane.resumeHere, confirmed: true as const }
    await expect(execute({ ...q, confirmed: undefined }, connected)).rejects.toThrow()
    await expect(execute({ ...q, action: 'stale' }, connected)).rejects.toThrow()
    await expect(execute({ ...q, generation: 'stale' }, connected)).rejects.toThrow()
    expect(mock.resumePane).not.toHaveBeenCalled()
    await execute(q, connected)
    expect(mock.resumePane).toHaveBeenCalledExactlyOnceWith('one', 'pane', sessionId, 'worker-test')
    await expect(execute(q, connected)).rejects.toThrow()
  } finally { useBootPanes.setState({ spawns: new Map() }) }
})
async function savedInventory() {
  const { workspaces } = await execute({ id: 'list', op: 'workspace.list' }, connected)
  return workspaces!.find((w) => w.id === 'saved')!
}

async function savedTarget(index = 1) {
  const row = await savedInventory()
  const pane = row.panes[index]
  return { id: 's', workspaceId: row.id, paneId: pane.id, action: pane.action }
}

test('desktop numbers skip parked panes without changing the order, targets or saved layouts', async () => {
  const w = snapshot()
  let leaf = 0, split = 0
  const layout = paneLayoutFor(5,
    () => ({
      type: 'leaf', name: leaf < 4 ? 'Task' : undefined,
      id: 'p' + leaf, terminalId: 't' + leaf++, agentId: 'codex',
    }),
    () => 'split-' + split++)
  mock.workspaces = [{ ...w, layout, drawerLeafIds: ['p0', 'p2'] }]
  const list = () => execute({ id: 'list', op: 'workspace.list' }, connected)
  const { workspaces } = await list()
  const panes = workspaces![0].panes
  expect(panes.map((p) => [p.id, p.number])).toEqual([
    ['p0', null], ['p1', 1], ['p2', null], ['p3', 2], ['p4', 3],
  ])
  expect(panes[4].name).toBe('codex · 3')
  expect(workspaces![1].panes[0]).not.toHaveProperty('number')

  mock.workspaces = [{ ...w, layout }]
  const restored = (await list()).workspaces![0].panes
  expect(restored.map((p) => p.number)).toEqual([1, 2, 3, 4, 5])
  expect(restored.map((p) => p.generation)).toEqual(panes.map((p) => p.generation))
})

test('workspace actions use the selected folder and reject invalid names and agents', async () => {
  const rename = { id: 'n', op: 'workspace.rename' as const, workspaceId: 'one' }
  for (const text of ['   ', 'x'.repeat(MAX_WORKSPACE_NAME_LENGTH + 1), 'a\nb', 'C:\\private'])
    await expect(execute({ ...rename, text }, connected)).rejects.toThrow()
  expect(mock.rename).not.toHaveBeenCalled()
  await execute({ ...rename, text: 'Design' }, connected)
  expect(mock.rename).toHaveBeenCalledWith('one', 'Design')

  const create = { ...rename, op: 'workspace.create' as const }
  await expect(execute({ ...create, agent: 'terminal' }, connected)).rejects.toThrow()
  const created = { workspaceId: 'second', paneId: 'new' }
  mock.create.mockReturnValueOnce(created)
  expect(await execute({ ...create, agent: 'claude-code' }, connected)).toEqual({ id: 'n', created })
  expect(mock.create.mock.calls).toEqual([[{
    cwd: 'private path', background: true, terminalCount: 1, agentIds: ['claude-code'],
  }]])
  expect(mock.inspect).not.toHaveBeenCalled()
})

async function codexChoices() {
  const list = await execute({ id: 'list', op: 'workspace.list' }, connected)
  return list.launch!.find(row => row.agent === 'codex')!.accounts.map(a => a.id)
}

test('only inventory lists include launch choices, and oversized saved lists still fit a watch frame', async () => {
  const store = useSavedWorkspacesStore.getState()
  const entries = store.entries
  try {
    store.entries = Array.from({ length: 3000 }, (_, i) => ({
      ...entries[0], id: 'entry-' + i, name: '界'.repeat(80),
    }))
    const inventory = await execute({ id: 'list', op: 'workspace.list' }, connected)
    expect(inventory.workspaces?.[0].id).toBe('one')
    expect(inventory.launch?.[0].accounts[1].name).toBe('Work')
    expect(new TextEncoder().encode(JSON.stringify({ ...inventory, event: 'workspace.changed' })).length)
      .toBeLessThan(730000)
    expect(inventory.note).toBeTruthy()
    const item = await execute({ id: 'get', op: 'workspace.get', workspaceId: 'one' }, connected)
    expect(item).not.toHaveProperty('launch')
  } finally {
    store.entries = entries
  }
})

test('a legacy workspace anchor stays valid, and an explicit Default never copies source credentials', async () => {
  const [account] = await codexChoices()
  const q = { ...request, op: 'workspace.create' as const, text: undefined, agent: 'codex' }
  const created = { workspaceId: 'second', paneId: 'new' }
  mock.create.mockReturnValue(created)
  expect(await execute(q, connected)).toEqual({ id: q.id, created })
  expect(await execute({ ...q, account }, connected)).toEqual({ id: q.id, created })
  expect(mock.inspect).toHaveBeenCalledOnce()
  for (const [config] of mock.create.mock.calls)
    expect(config).toEqual({ cwd: 'private path', background: true, terminalCount: 1, agentIds: ['codex'] })
})

test('a named workspace uses the chosen profile and the desktop folder, and returns only new IDs', async () => {
  const [, account] = await codexChoices()
  const created = { workspaceId: 'second', paneId: 'new' }
  mock.create.mockReturnValueOnce(created)
  const q = { id: 'n', op: 'workspace.create' as const, agent: 'codex', workspaceId: 'one', account, text: '  Design  ' }
  expect(await execute(q, connected)).toEqual({ id: q.id, created })
  expect(mock.inspect).toHaveBeenCalledWith('private path', [
    { agentId: 'codex', cwd: 'private path', accountId: 'private-id' },
  ])
  expect(mock.create).toHaveBeenCalledWith({
    cwd: 'private path', background: true, terminalCount: 1, agentIds: ['codex'], name: 'Design',
    accountIds: ['private-id'], accountSelections: { codex: { mode: 'fixed', accountId: 'private-id' } },
  })
})

test.each(['pane.create', 'session.create'] as const)('%s forwards explicit Default and named profiles', async op => {
  const [defaultHandle, named] = await codexChoices()
  const q = { ...request, op, agent: 'codex', text: undefined }
  const created = { workspaceId: 'one', paneId: 'new' }
  mock.split.mockReturnValue(created)
  for (const account of [defaultHandle, named]) {
    expect(await execute({ ...q, account }, connected)).toEqual({ id: q.id, created })
    expect(mock.split).toHaveBeenLastCalledWith('pane', 'horizontal', 'codex', 'one',
      account === defaultHandle ? {} : { accountId: 'private-id' }, 'pane')
  }
})

const workspaceSplit = () => ({
  ...request, op: 'session.create' as const, text: undefined, agent: 'codex', account: 'workspace',
})

test('Workspace setting inspects and pins the same-agent source, a fixed override or a different agent’s Default', async () => {
  mock.account = 'private-id'
  const w = snapshot()
  const q = { ...workspaceSplit(), generation: await generation() }
  const created = { workspaceId: 'one', paneId: 'new' }
  mock.split.mockReturnValue(created)
  expect(await execute(q, connected)).toEqual({ id: q.id, created })
  expect(mock.inspect).toHaveBeenLastCalledWith(w.cwd, [{ cwd: w.cwd, agentId: 'codex', accountId: 'private-id' }])
  expect(mock.split).toHaveBeenLastCalledWith('pane', 'horizontal', 'codex', w.id, { accountId: 'private-id' }, 'pane')
  useAgentAccountsStore.setState({ accounts: [
    ...useAgentAccountsStore.getState().accounts,
    { id: 'fixed', name: 'Another', agentId: 'codex', configDir: 'other-dir' },
  ] })
  mock.workspaces = [{ ...w, accountSelections: { codex: { mode: 'fixed', accountId: 'fixed' } } }]
  await execute(q, connected)
  expect(mock.inspect).toHaveBeenLastCalledWith(w.cwd, [{ cwd: w.cwd, agentId: 'codex', accountId: 'fixed' }])
  expect(mock.split).toHaveBeenLastCalledWith('pane', 'horizontal', 'codex', w.id, { accountId: 'fixed' }, 'pane')
  await execute({ ...q, op: 'pane.create', agent: 'claude-code' }, connected)
  expect(mock.inspect).toHaveBeenLastCalledWith(w.cwd, [{ cwd: w.cwd, agentId: 'claude-code', accountId: undefined }])
  expect(mock.split).toHaveBeenLastCalledWith('pane', 'horizontal', 'claude-code', w.id, {}, 'pane')
})

test('Workspace setting rejects deleted source and fixed profiles, even if another account is usable', async () => {
  await expect(execute(workspaceSplit(), connected)).rejects.toThrow()
  mock.account = 'private-id'
  const w = snapshot()
  mock.workspaces = [{ ...w, accountSelections: { codex: { mode: 'fixed', accountId: 'gone' } } }]
  const q = { ...workspaceSplit(), generation: await generation() }
  await expect(execute(q, connected)).rejects.toThrow()
  await expect(execute({ ...q, op: 'workspace.create' }, connected)).rejects.toThrow()
  expect(mock.inspect).not.toHaveBeenCalled()
  expect(mock.create).not.toHaveBeenCalled()
  expect(mock.split).not.toHaveBeenCalled()
})

test.each(['removed', 'replaced', 'changed', 'generation', 'peer', 'unavailable'])(
  'Workspace setting fails closed on %s during inspection', async change => {
    useAgentAccountsStore.setState({ accounts: [
      ...useAgentAccountsStore.getState().accounts,
      { id: 'alternative', name: 'Another', agentId: 'codex', configDir: 'other-dir' },
    ] })
    const w: Workspace = { ...snapshot(), accountSelections: { codex: { mode: 'fixed', accountId: 'private-id' } } }
    mock.workspaces = [w]
    mock.inspect.mockImplementationOnce(async () => {
      const [profile] = useAgentAccountsStore.getState().accounts
      if (change === 'removed') useAgentAccountsStore.setState({ accounts: [] })
      if (change === 'replaced') useAgentAccountsStore.setState({ accounts: [{ ...profile, configDir: 'new-dir' }] })
      if (change === 'changed') mock.workspaces = [{ ...w, accountSelections: {
        codex: { mode: 'fixed', accountId: 'alternative' },
      } }]
      if (change === 'generation') mock.generation = 'next'
      if (change === 'peer') clearPeerCatalogs()
      return { rootAvailable: true, panes: [{ directoryAvailable: true, accountAvailable: change !== 'unavailable' }] }
    })
    await expect(execute(workspaceSplit(), connected)).rejects.toThrow()
    expect(mock.inspect).toHaveBeenCalledOnce()
    expect(mock.split).not.toHaveBeenCalled()
  },
)

test.each(['workspace', 'source'])('Workspace setting pins the %s pool, including its initial member', async mode => {
  const pool: AccountPool = {
    id: 'pool', name: 'Pool', provider: 'claude-code', members: ['member', null], threshold: 90, whenExhausted: 'resume',
  }
  useAgentAccountsStore.setState({ accounts: [
    { id: 'member', agentId: 'claude-code', name: 'Member', configDir: 'private-dir' },
  ] })
  mock.agent = 'claude-code'
  mock.account = 'member'
  const w = snapshot()
  if (w.layout.type !== 'leaf') throw Error('expected single pane')
  if (mode === 'workspace') w.accountSelections = { 'claude-code': { mode: 'pool', poolId: pool.id } }
  else w.layout.poolId = pool.id
  const q = { ...workspaceSplit(), agent: 'claude-code', generation: await generation() }
  await expect(execute(q, connected)).rejects.toThrow()
  expect(mock.inspect).not.toHaveBeenCalled()
  useAccountPoolStore.setState({ pools: [pool] })
  const created = { workspaceId: w.id, paneId: 'new' }
  mock.split.mockReturnValue(created)
  expect(await execute(q, connected)).toEqual({ id: q.id, created })
  expect(mock.inspect).toHaveBeenCalledWith(w.cwd, [{ cwd: w.cwd, agentId: 'claude-code', accountId: 'member' }])
  expect(mock.split).toHaveBeenCalledWith('pane', 'horizontal', 'claude-code', w.id, { accountId: 'member', poolId: pool.id }, 'pane')
  useAccountPoolStore.setState({ refresh: async () => {
    useAccountPoolStore.setState({ pools: [{ ...pool, members: [null] }] })
  } })
  await expect(execute(q, connected)).rejects.toThrow()
  expect(mock.split).toHaveBeenCalledOnce()
})

test('rejects invalid launch fields, stale source panes and account handles on unrelated operations', async () => {
  const [, account] = await codexChoices()
  const q = { id: 'n', op: 'workspace.create' as const, agent: 'codex', workspaceId: 'one', account }
  for (const extra of [
    { text: '' }, { text: null }, { text: 42 }, { text: 'c:/folder' }, { account: null }, { account: {} },
    { account: 'private-id' }, { agent: 'claude-code' }, { agent: ['codex'] }, { cwd: 'elsewhere' },
    { workspaceId: 'saved' }, { paneId: 'pane', generation: 'old' }, { generation: request.generation },
    { recentId: 'foreign' }, { action: 'unrelated' },
    { op: 'session.create', paneId: 'pane', generation: request.generation, text: 'unused' },
    { op: 'workspace.rename', text: 'name' }, { op: 'workspace.close' }, { op: 'workspace.list' },
  ]) await expect(execute({ ...q, ...extra } as typeof q, connected)).rejects.toThrow()
  clearPeerCatalogs()
  await expect(execute(q, connected)).rejects.toThrow()
  expect(mock.inspect).not.toHaveBeenCalled()
  expect(mock.create).not.toHaveBeenCalled()
  expect(mock.rename).not.toHaveBeenCalled()
  expect(mock.split).not.toHaveBeenCalled()
  expect(mock.closeWorkspace).not.toHaveBeenCalled()
})

test.each(['profile', 'folder', 'agent', 'generation', 'peer', 'disconnect', 'missing', 'error', 'limit', 'parked', 'root'])(
  'revalidates %s after the explicit launch inspection', async change => {
    const w = snapshot()
    const [, account] = await codexChoices()
    let active = true
    mock.inspect.mockImplementationOnce(async () => {
      if (change === 'profile') useAgentAccountsStore.setState({ accounts: [] })
      if (change === 'folder') mock.workspaces = [{ ...w, cwd: 'changed' }]
      if (change === 'agent') useAgentAvailabilityStore.setState({ availability: { codex: false } })
      if (change === 'generation') mock.generation = 'next'
      if (change === 'parked') mock.workspaces = [{ ...w, drawerLeafIds: ['pane'] }]
      if (change === 'peer') clearPeerCatalogs()
      if (change === 'disconnect') active = false
      if (change === 'error') throw Error('private path')
      if (change === 'limit') mock.workspaces = [
        w, ...Array.from({ length: MAX_WORKSPACES - 1 }, (_, i) => ({ ...w, id: 'other-' + i })),
      ]
      return { rootAvailable: change !== 'root', panes: [{ directoryAvailable: true, accountAvailable: change !== 'missing' }] }
    })
    const op = change === 'limit' ? 'workspace.create' : 'session.create'
    await expect(execute({ ...request, op, account, agent: 'codex', text: undefined }, () => active))
      .rejects.toThrow('Unavailable or stale target')
    expect(mock.inspect).toHaveBeenCalledOnce()
    expect(mock.create).not.toHaveBeenCalled()
    expect(mock.split).not.toHaveBeenCalled()
  },
)

test('workspace.close rejects stale or missing consent before another inventory reaches the phone', async () => {
  const w = snapshot()
  const close = { id: 'close', op: 'workspace.close' as const, workspaceId: w.id }
  const { workspaces } = await execute({ id: 'list', op: 'workspace.list' }, connected)
  const initial = workspaceGeneration(workspaces![0])
  await expect(execute(close, connected)).rejects.toThrow()
  const q = { ...close, generation: initial }
  const layout = splitLeaf(w.layout, 'pane', 'horizontal', {
    type: 'leaf', id: 'new', terminalId: 'new-terminal', agentId: 'claude-code',
  }, 'split')
  mock.workspaces = [{ ...w, layout, drawerLeafIds: ['new'] }]
  await expect(execute(q, connected)).rejects.toThrow()
  mock.workspaces = [{ ...w, name: 'Renamed' }]
  await expect(execute(q, connected)).rejects.toThrow()
  mock.workspaces = [w]
  mock.state = 'working'
  await expect(execute(q, connected)).rejects.toThrow()
  mock.state = 'idle'
  mock.generation = 'next'
  await expect(execute(q, connected)).rejects.toThrow()
  expect(mock.closeWorkspace).not.toHaveBeenCalled()
})

test('pane.close rejects changes of task between inventory and approval', async () => {
  const q = { ...request, op: 'pane.close' as const, lastPane: true }
  mock.state = 'working'
  await expect(execute(q, connected)).rejects.toThrow()
  const first = { ...q, action: (await currentPane()).action }
  mock.since++
  await expect(execute(first, connected)).rejects.toThrow()
  const second = { ...q, action: (await currentPane()).action }
  mock.state = 'idle'
  await expect(execute(second, connected)).rejects.toThrow()
  expect(mock.closePane).not.toHaveBeenCalled()
  mock.state = 'working'
  await execute({ ...q, action: (await currentPane()).action }, connected)
  expect(mock.closePane).toHaveBeenCalledOnce()
})

test('pane.close rejects a new last pane before the next watch or after desktop approval', async () => {
  const single = snapshot()
  const layout = splitLeaf(single.layout, 'pane', 'horizontal', {
    type: 'leaf', id: 'sibling', terminalId: 'other', agentId: 'codex',
  }, 'split')
  mock.workspaces = [{ ...single, layout, drawerLeafIds: ['sibling'] }]
  const q = { ...request, op: 'pane.close' as const, lastPane: false, generation: await generation() }
  await execute(q, connected)
  const canClose = mock.closePane.mock.calls[0][1]
  mock.workspaces = [single]
  await expect(execute(q, connected)).rejects.toThrow()
  await expect(execute({ ...q, lastPane: undefined }, connected)).rejects.toThrow()
  expect(mock.closePane).toHaveBeenCalledOnce()
  expect(canClose()).toBe(false)
})

test.each(['pane.close', 'workspace.close'] as const)('%s rechecks the target and peer after desktop approval', async (op) => {
  const w = snapshot()
  mock.state = 'working'
  const { workspaces } = await execute({ id: 'list', op: 'workspace.list' }, connected)
  const row = workspaces![0]
  const q = op === 'pane.close'
    ? { ...request, op, action: row.panes[0].action, lastPane: true }
    : { id: 'close', op, workspaceId: row.id, generation: workspaceGeneration(row) }
  let active = true
  await execute(q, () => active)
  const close = op === 'pane.close' ? mock.closePane : mock.closeWorkspace
  const canClose = close.mock.calls[0][1]
  expect(canClose()).toBe(true)
  active = false
  expect(canClose()).toBe(false)
  active = true
  const layout = splitLeaf(w.layout, 'pane', 'horizontal', {
    type: 'leaf', id: 'new', terminalId: 'other', agentId: 'codex',
  }, 'split')
  mock.workspaces = [{ ...w, layout }]
  expect(canClose()).toBe(false)
  mock.workspaces = [w]
  expect(canClose()).toBe(true)
  mock.since++
  expect(canClose()).toBe(false)
  mock.workspaces = []
  expect(canClose()).toBe(false)
})

test.each(['pane.close', 'workspace.close'] as const)('%s reports desktop confirmation only while pending', async (op) => {
  snapshot()
  const close = op === 'pane.close' ? mock.closePane : mock.closeWorkspace
  const { workspaces } = await execute({ id: 'list', op: 'workspace.list' }, connected)
  const q = op === 'pane.close' ? { ...request, op, lastPane: true } :
    { id: 'close', op, workspaceId: 'one', generation: workspaceGeneration(workspaces![0]) }
  expect((await execute(q, connected)).note).toBe('Check desktop for confirmation')
  expect(close).toHaveBeenCalledWith(op === 'pane.close' ? 'pane' : 'one', expect.any(Function))
  close.mockImplementationOnce(() => { mock.workspaces = [] })
  expect((await execute(q, connected)).note).toBeUndefined()
  await expect(execute(q, connected)).rejects.toThrow()
  expect(close).toHaveBeenCalledTimes(2)
})

test('a new session divides the roomiest visible pane and keeps the account of the requested one', async () => {
  mock.account = 'private-id'
  const w = snapshot()
  const pane = (id: string): LeafNode => ({ type: 'leaf', id, terminalId: id })
  // Side by side: half, quarter, eighth, eighth. The phone names the last.
  const layout = splitLeaf(splitLeaf(splitLeaf(pane('a'), 'a', 'horizontal', pane('b'), '1'),
    'b', 'horizontal', pane('c'), '2'), 'c', 'horizontal', w.layout as LeafNode, '3')
  const q = { ...workspaceSplit(), generation: await generation() }
  const created = { workspaceId: 'one', paneId: 'new' }
  mock.split.mockReturnValue(created)
  for (const [state, direction, at] of [
    [{}, 'vertical', 'a'],
    [{ drawerLeafIds: ['a'] }, 'vertical', 'b'],
    [{ floating: [{ leafId: 'a', x: 0, y: 0, w: 1, h: 1 }] }, 'vertical', 'b'],
  ] as const) {
    mock.workspaces = [{ ...w, layout, ...state } as unknown as Workspace]
    expect(await execute(q, connected)).toEqual({ id: q.id, created })
    expect(mock.split).toHaveBeenLastCalledWith('pane', direction, 'codex', w.id, { accountId: 'private-id' }, at)
  }
})

test.each(['pane.create', 'session.create'] as const)('%s targets one pane and checks that the split took effect', async (op) => {
  const w = snapshot()
  const q = { ...request, op, agent: 'claude-code', text: undefined }
  await expect(execute({ ...q, agent: 'terminal' }, connected)).rejects.toThrow()
  expect(mock.split).not.toHaveBeenCalled()
  await expect(execute(q, connected)).rejects.toThrow()
  const created = { workspaceId: 'one', paneId: 'new' }
  mock.split.mockImplementationOnce(() => {
    const layout = splitLeaf(w.layout, 'pane', 'horizontal', {
      type: 'leaf', id: 'new', terminalId: 'new-terminal', agentId: 'claude-code',
    }, 'split')
    mock.workspaces = [{ ...w, layout }]
    return created
  })
  await expect(execute(q, connected)).resolves.toEqual({ id: request.id, created })
  expect(mock.split).toHaveBeenLastCalledWith('pane', 'horizontal', 'claude-code', 'one', undefined, 'pane')
  const query = { ...q, paneId: 'new' }
  const full = await execute({ ...query, op: 'workspace.get' }, connected)
  expect(full.workspaces?.[0].panes.map((p) => p.id)).toEqual(['pane', 'new'])
  for (const op of ['pane.get', 'session.get', 'agent.status'] as const) {
    const result = await execute({ ...query, op }, connected)
    expect(result.workspaces?.[0].panes).toEqual([expect.objectContaining({ id: 'new', agent: q.agent })])
    await expect(execute({ ...query, op, paneId: 'removed' }, connected)).rejects.toThrow()
  }
})

test('workspace and pane limits prevent mutations before calling the store', async () => {
  const w = snapshot()
  mock.workspaces = Array.from({ length: MAX_WORKSPACES }, (_, i): Workspace => ({
    ...w, id: i ? 'workspace-' + i : w.id,
    layout: { type: 'leaf', id: 'p' + i, terminalId: 'terminal-' + i },
  }))
  await expect(execute({ id: 'full', workspaceId: 'one', op: 'workspace.create', agent: 'codex' }, connected)).rejects.toThrow()
  await expect(execute({ ...await savedTarget(), op: 'session.resume' }, connected)).rejects.toThrow()
  await expect(execute(await restoreRequest(), connected)).rejects.toThrow()
  expect(mock.create).not.toHaveBeenCalled()
  expect(mock.open).not.toHaveBeenCalled()
  let next = 0
  const layout = paneLayoutFor(MAX_PANES,
    () => ({ type: 'leaf', id: 'p' + next, terminalId: 't' + next++ }),
    () => 'split-' + next++)
  mock.workspaces = [{ ...w, layout }]
  const pane = await currentPane()
  await expect(execute({
    ...request, paneId: pane.id, generation: pane.generation, op: 'pane.create', agent: 'codex', text: undefined,
  }, connected)).rejects.toThrow()
  expect(mock.split).not.toHaveBeenCalled()
})

test('live output is bounded and stale generations cannot read or close the next spawn', async () => {
  const tail = 'x'.repeat(60000)
  mock.screen.mockReturnValue('discarded' + tail)
  const read = { ...request, op: 'pane.read' as const }
  expect(await execute(read, connected)).toEqual({ id: request.id, generation: request.generation, output: tail })
  expect(mock.screen).toHaveBeenCalledWith('secret', true)
  mock.generation = 'next'
  await expect(execute(read, connected)).rejects.toThrow()
  await expect(execute({ ...request, op: 'pane.close', lastPane: true }, connected)).rejects.toThrow()
  expect(mock.screen).toHaveBeenCalledTimes(1)
  expect(mock.closePane).not.toHaveBeenCalled()
})

test('scrollback requires a valid page and current terminal generation', async () => {
  const read = { ...request, op: 'pane.read' as const, offset: 99 }
  expect(await execute(read, connected)).toMatchObject({ scrollback: 'older', olderOutput: 7 })
  for (const offset of [-1, 0, 0.5, 15]) await expect(execute({ ...read, offset }, connected)).rejects.toThrow()
  mock.generation = 'next'
  await expect(execute(read, connected)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
})

const older = 'a'.repeat(64)
const page = {
  found: true, truncated: false, older,
  messages: [{ role: 'user', text: 'hello', key: 'b'.repeat(64) }],
}

function historyProfile(id = mock.account) {
  const profile = { id, name: 'Work', agentId: 'codex' as const, configDir: 'private-dir' }
  useAgentAccountsStore.setState({ accounts: [profile], error: null })
  return profile
}

async function treeRequest() {
  clearPeerCatalogs()
  mock.tree.mockReset()
  historyProfile()
  mock.session = 'root'
  const pane = await currentPane()
  expect(pane.agentTree).toBe(true)
  return { id: 'list', op: 'agent.tree' as const, workspaceId: 'one', paneId: 'pane', generation: pane.generation }
}

test('agent tree lists and pages only a child of the PC-selected session and account', async () => {
  expect((await currentPane()).agentTree).toBeUndefined()
  const q = await treeRequest()
  const branch = 'c'.repeat(64)
  const agents = [{ id: branch, title: 'Reviewer', state: 'idle' }]
  mock.tree.mockResolvedValue({ agents, partial: true, page: { ...page,
    messages: [{ ...page.messages[0], activity: { kind: 'tool', action: 'call', detail: older } }] } })
  expect(await execute(q, connected)).toEqual({ id: q.id, generation: q.generation, agents, partial: true })
  const data = await execute({ ...q, branch, before: older }, connected)
  expect(data.page?.messages[0].activity).toEqual({ kind: 'tool', action: 'call' })
  expect(mock.tree).toHaveBeenLastCalledWith('codex', 'root', 'private', branch, older)
  expect(mock.write).not.toHaveBeenCalled()
})

test('agent tree rejects unscoped reads, malformed handles and invalid field combinations', async () => {
  const q = await treeRequest()
  for (const fields of [{ branch: 'other' }, { branch: older, before: 'bad' }, { before: older },
    { generation: older }, { generation: undefined }, { recentId: 'other' }, { account: 'other' },
    { op: 'thread.get' as const, branch: older }, { text: 'write' }])
    await expect(execute({ ...q, ...fields }, connected)).rejects.toThrow()
  expect(mock.tree).not.toHaveBeenCalled()
})

test.each(['profile', 'pane', 'disconnect'])('agent tree rechecks %s before replying', async change => {
  const q = await treeRequest()
  let active = true
  mock.tree.mockImplementation(async () => {
    if (change === 'profile') {
      useAgentAccountsStore.setState({ accounts: [] })
      historyProfile()
    } else if (change === 'pane') mock.session = 'other'
    else active = false
    return { agents: [] }
  })
  await expect(execute(q, () => active)).rejects.toThrow()
  expect(mock.tree).toHaveBeenCalledOnce()
})

test('agent tree bounds native bursts, unavailable children and oversized responses', async () => {
  const q = await treeRequest()
  mock.tree.mockRejectedValueOnce(Error('private path'))
    .mockResolvedValueOnce({ agents: [], page })
    .mockResolvedValueOnce({ agents: [{ title: 'x'.repeat(730000) }] })
    .mockResolvedValue({ agents: [] })
  expect((await execute(q, connected)).error).toMatch(/^Agent history unavailable/)
  expect((await execute({ ...q, branch: older }, connected)).error).toMatch(/^Agent history unavailable/)
  expect((await execute(q, connected)).error).toMatch(/too large/)
  for (let i = 3; i < 12; i++) expect((await execute(q, connected)).agents).toEqual([])
  expect((await execute(q, connected)).error).toMatch(/wait/)
  expect(mock.tree).toHaveBeenCalledTimes(12)
})

for (const kind of ['live', 'saved']) {
  test.each(['removal', 'replacement', 'removal and restoration', 'replacement and restoration'])(
    kind + ' history drops a profile %s during IPC before publishing a watch version', async (change) => {
      const profile = historyProfile(kind === 'live' ? mock.account : 'private saved')
      mock.session = 'first'
      const q = kind === 'live' ? { ...request, generation: await generation() } : await savedTarget()
      mock.read.mockImplementationOnce(async () => {
        const accounts = change.startsWith('removal') ? [] : [{ ...profile, configDir: 'other-dir' }]
        useAgentAccountsStore.setState({ accounts })
        if (change.endsWith('restoration')) useAgentAccountsStore.setState({ accounts: [profile] })
        return ['unpublished', page]
      })
      const cursor = { version: 'prior' }
      await expect(execute({ ...q, op: 'thread.get' }, connected, cursor)).rejects.toThrow()
      expect(mock.read).toHaveBeenCalledOnce()
      expect(cursor.version).toBeUndefined()
    },
  )
}

test('history checks named profiles before IPC but permits unrelated edits and the default profile', async () => {
  mock.session = 'first'
  const requestHistory = async () => execute({
    ...request, generation: await generation(), op: 'thread.get', before: older,
  }, connected)
  await expect(requestHistory()).rejects.toThrow()
  expect(mock.read).not.toHaveBeenCalled()
  const profile = historyProfile()
  mock.read.mockImplementationOnce(async () => {
    useAgentAccountsStore.setState({ accounts: [{ ...profile, name: 'Renamed' }, { ...profile, id: 'another' }] })
    return ['current', page]
  })
  expect((await requestHistory()).page).toEqual(page)
  const w = snapshot()
  if (w.layout.type !== 'leaf') throw Error()
  delete w.layout.accountId
  mock.read.mockImplementationOnce(async () => {
    useAgentAccountsStore.setState({ accounts: [] })
    return ['default', page]
  })
  expect((await requestHistory()).page).toEqual(page)
})

test('saved history and resume select the same account and session without exposing local fields', async () => {
  const savedPane = await savedTarget()
  historyProfile('private saved')
  mock.read.mockResolvedValueOnce(['private version', page])
  const before = 'c'.repeat(64)
  const result = await execute({ ...savedPane, op: 'thread.get', before }, connected)
  expect(mock.read).toHaveBeenCalledWith('codex', 'second', 'private saved', undefined, before)
  expect(result.page).toEqual(page)
  expect(JSON.stringify(result)).not.toContain('private')
  await execute({ ...savedPane, op: 'session.resume' }, connected)
  expect(mock.create).toHaveBeenCalledWith({
    background: true, cwd: 'private path', terminalCount: 0, agentIds: [],
    resumePanes: [expect.objectContaining({ sessionId: 'second', accountId: 'private saved', agentId: 'codex' })],
  })
})

test.each(['forgotten', 'replaced', 'restored', 'disconnected'])('drops a saved transcript if %s during IPC', async (change) => {
  const savedPane = await savedTarget()
  historyProfile('private saved')
  const saved = useSavedWorkspacesStore.getState()
  const original = saved.entries
  let active = true
  const cursor: { version?: string } | undefined = change === 'forgotten' ? undefined : {}
  mock.read.mockImplementationOnce(async () => {
    if (change === 'forgotten') saved.entries = []
    if (change === 'replaced') saved.entries = [{ ...original[0] }]
    if (change === 'restored') mock.workspaces = [{ ...snapshot(), savedId: savedPane.workspaceId }]
    if (change === 'disconnected') active = false
    return ['unpublished', page]
  })
  try {
    await expect(execute({ ...savedPane, op: 'thread.get' }, () => active, cursor)).rejects.toThrow()
    expect(mock.read).toHaveBeenCalledOnce()
    expect(cursor?.version).toBeUndefined()
  } finally {
    saved.entries = original
  }
})

test('resume rechecks for a locally opened session after host inspection', async () => {
  mock.detached.mockImplementationOnce(async () => {
    mock.session = 'second'
    return []
  })
  await expect(execute({ ...await savedTarget(), op: 'session.resume' }, connected)).rejects.toThrow()
  expect(mock.create).not.toHaveBeenCalled()
})

async function restoreRequest() {
  const row = await savedInventory()
  return { id: 'r', op: 'workspace.restore' as const, workspaceId: row.id, generation: row.generation }
}

test('saved targets survive no-op updates but expire on loss of access', async () => {
  const saved = useSavedWorkspacesStore.getState()
  const original = saved.entries
  const row = await savedInventory()
  try {
    saved.entries = structuredClone(original)
    expect(await savedInventory()).toEqual(row)
    saved.entries = [{ ...saved.entries[0], autoOpen: 1, updatedAt: 2 }]
    expect(await savedInventory()).toEqual(row)
    clearPeerCatalogs()
    const next = await savedInventory()
    expect(next.generation).not.toBe(row.generation)
    expect(next.panes[0].id).not.toBe(row.panes[0].id)
  } finally {
    saved.entries = original
  }
})

test('saved chat retains its identity through transport retries without recovering consent', async () => {
  const restore = await restoreRequest()
  const pane = await savedTarget()
  const resume = { ...pane, op: 'session.resume' as const }
  // The relay reports left and joined separately for the same paired phone.
  clearPeerCatalogs({ keepSavedChats: true })
  clearPeerCatalogs({ keepSavedChats: true })
  const next = await savedTarget()
  expect(next.paneId).toBe(pane.paneId)
  expect(next.action).not.toBe(pane.action)
  expect((await restoreRequest()).generation).not.toBe(restore.generation)
  await expect(execute(restore, connected)).rejects.toThrow()
  await expect(execute(resume, connected)).rejects.toThrow()
  await expect(execute({ ...resume, action: undefined }, connected)).rejects.toThrow()
  expect(mock.open).not.toHaveBeenCalled()
  expect(mock.detached).not.toHaveBeenCalled()
  expect(mock.create).not.toHaveBeenCalled()
  historyProfile('private saved')
  mock.read.mockResolvedValueOnce(['version', page])
  const read = await execute({ ...next, op: 'thread.get' }, connected)
  expect(read.page).toEqual(page)
  await execute({ ...next, op: 'session.resume' }, connected)
  expect(mock.create).toHaveBeenCalledOnce()
})

test('saved approvals cannot survive transport renewal during desktop inspection', async () => {
  let allowed: boolean | undefined
  mock.open.mockImplementationOnce(async (_id: string, canRestore: () => boolean) => {
    clearPeerCatalogs({ keepSavedChats: true })
    allowed = canRestore()
  })
  await expect(execute(await restoreRequest(), connected)).rejects.toThrow()
  expect(allowed).toBe(false)
  mock.detached.mockImplementationOnce(async () => {
    clearPeerCatalogs({ keepSavedChats: true })
    return []
  })
  await expect(execute({ ...await savedTarget(), op: 'session.resume' }, connected)).rejects.toThrow()
  expect(mock.detached).toHaveBeenCalledOnce()
  expect(mock.create).not.toHaveBeenCalled()
})

test.each(['thread.get', 'session.resume'] as const)('saved %s rejects a replaced pane before the next watch', async (op) => {
  const saved = useSavedWorkspacesStore.getState()
  const original = saved.entries
  const q = await savedTarget()
  try {
    const layout = structuredClone(original[0].layout)
    if (layout.type !== 'split' || layout.children[1].type !== 'leaf') throw Error('expected two panes')
    layout.children[1].sessionId = 'replacement'
    saved.entries = [{ ...original[0], layout }]
    await expect(execute({ ...q, op }, connected)).rejects.toThrow()
    expect(mock.read).not.toHaveBeenCalled()
    expect(mock.detached).not.toHaveBeenCalled()
    expect(mock.create).not.toHaveBeenCalled()
    expect((await savedTarget()).paneId).not.toBe(q.paneId)
  } finally {
    saved.entries = original
  }
})

test('workspace.restore rejects a replaced snapshot even with the same id, timestamp and pane count', async () => {
  const saved = useSavedWorkspacesStore.getState()
  const original = saved.entries
  const q = await restoreRequest()
  try {
    const layout = structuredClone(original[0].layout)
    if (layout.type !== 'split' || layout.children[0].type !== 'leaf') throw Error('expected two panes')
    layout.children[0].sessionId = 'replacement'
    saved.entries = [{ ...original[0], layout }]
    await expect(execute(q, connected)).rejects.toThrow()
    await expect(execute({ ...q, generation: undefined }, connected)).rejects.toThrow()
    expect(mock.open).not.toHaveBeenCalled()
    const next = await restoreRequest()
    expect(next.generation).not.toBe(q.generation)
    expect(next.generation).not.toMatch(/replacement|private|host-1/)
  } finally {
    saved.entries = original
  }
})

test('successful restore replaces the saved entry in the remote inventory', async () => {
  const w = snapshot()
  mock.open.mockImplementationOnce(async (savedId: string, canRestore: () => boolean) => {
    if (canRestore()) mock.workspaces = [w, {
      ...w, savedId, id: 'restored',
      layout: { type: 'leaf', id: 'second', terminalId: 'restored-pty', agentId: 'codex', sessionId: 'second' },
    }]
  })
  await execute(await restoreRequest(), connected)
  const result = await execute({ id: 'w', op: 'workspace.list' }, connected)
  expect(result.workspaces?.map((row) => row.id)).toEqual(['one', 'restored'])
})

test('disallowed prompts never mark a draft or write to the terminal', async () => {
  for (const text of [' ', '  /quit', 'x'.repeat(MAX_PROMPT_LENGTH + 1)])
    await expect(execute({ ...request, text }, connected)).rejects.toThrow()
  mock.bracketed = false
  await expect(execute(request, connected)).rejects.toThrow()
  expect(mock.aliveCheck).not.toHaveBeenCalled()
  expect(mock.write).not.toHaveBeenCalled()
  expect(typing.getState().dirty.secret).toBeFalsy()
})

test.each(['bracketed', 'composing', 'draft'] as const)('rechecks %s after liveness before pasting', async (field) => {
  mock.aliveCheck.mockImplementationOnce(async () => {
    mock[field] = field !== 'bracketed'
    return true
  })
  await expect(execute(request, connected)).rejects.toThrow()
  expect(mock.aliveCheck).toHaveBeenCalledWith('secret')
  expect(mock.write).not.toHaveBeenCalled()
  expect(mock.reset).not.toHaveBeenCalled()
})

test('restore checks every saved session before opening and again after inspection', async () => {
  const q = await restoreRequest()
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
  historyProfile()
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

test('an idle survivor exposes only the last reported transcript for this process and owner', async () => {
  mock.account = mock.bound
  historyProfile()
  try {
    mock.preview = { spawn: mock.generation, id: 'previous' }
    const pane = await currentPane()
    expect(pane).toMatchObject({ history: true, historyPreview: true })
    expect(pane.agentTree).toBeUndefined()
    const q = { ...request, op: 'thread.get' as const, generation: pane.generation }
    mock.read.mockResolvedValueOnce(['version', { ...page,
      messages: [{ ...page.messages[0], activity: { kind: 'tool', action: 'call', detail: older } }] }])
    const result = await execute(q, connected)
    expect(result.page?.messages[0].activity).toEqual({ kind: 'tool', action: 'call' })
    expect(mock.read.mock.calls[0][1]).toBe('previous')
    await expect(execute({ ...q, op: 'agent.tree' }, connected)).rejects.toThrow()
    mock.bound = 'other'
    expect((await currentPane()).history).toBe(false)
    mock.bound = mock.account
    mock.read.mockImplementationOnce(async () => {
      mock.preview = undefined
      mock.session = 'current'
      return ['old', page]
    })
    await expect(execute({ ...q, generation: await generation() }, connected)).rejects.toThrow()
    expect((await currentPane()).historyPreview).toBeUndefined()
  } finally { mock.preview = undefined; mock.bound = 'private-id' }
})

test('a live watch uses the desktop cursor and omits unchanged history', async () => {
  historyProfile()
  const cursor: { version?: string } = {}
  const q = { ...request, op: 'thread.get' as const }
  await expect(execute(q, connected, cursor)).rejects.toThrow()
  expect(mock.read).not.toHaveBeenCalled()
  mock.session = 'first'
  q.generation = await generation()
  mock.read.mockResolvedValueOnce(['private cursor', page])
    .mockResolvedValueOnce(['private cursor', null])
    .mockResolvedValueOnce(['', null])
    .mockRejectedValueOnce(Error('still locked'))
    .mockResolvedValueOnce(['private new', page])
  const initial = await execute(q, connected, cursor)
  expect(initial.page).toEqual(page)
  expect(JSON.stringify(initial)).not.toContain('private')
  const silent = { id: request.id, generation: q.generation }
  expect(await execute(q, connected, cursor)).toEqual(silent)
  expect(mock.read).toHaveBeenLastCalledWith('codex', 'first', 'private', 'private cursor', undefined)
  expect(await execute(q, connected, cursor)).toEqual(silent)
  expect(cursor.version).toBeUndefined()
  const unavailable = await execute(q, connected, cursor)
  expect(unavailable).toMatchObject({ target: 'one/pane', error: expect.any(String) })
  expect(mock.read).toHaveBeenLastCalledWith('codex', 'first', 'private', undefined, undefined)
  expect(cursor.version).toBeUndefined()
  expect((await execute(q, connected, cursor)).page).toEqual(page)
  expect(mock.read).toHaveBeenLastCalledWith('codex', 'first', 'private', undefined, undefined)
  expect(cursor.version).toBe('private new')
})

test('native pages retain their keys, sparse continuations and explicit read errors', async () => {
  historyProfile()
  mock.session = 'first'
  const q = { ...request, op: 'thread.get' as const, generation: await generation() }
  const sparse = { ...page, messages: [], truncated: true, older: 'd'.repeat(64) }
  mock.read.mockResolvedValueOnce(['hidden', page]).mockResolvedValueOnce(['hidden', sparse])
    .mockRejectedValueOnce(Error('private path'))
  expect((await execute(q, connected)).page).toEqual(page)
  expect(mock.read).toHaveBeenLastCalledWith('codex', 'first', 'private', undefined, undefined)
  const earlier = await execute({ ...q, before: older }, connected)
  expect(earlier).toEqual({ id: request.id, generation: q.generation, page: sparse })
  expect(mock.read).toHaveBeenLastCalledWith('codex', 'first', 'private', undefined, older)
  const error = await execute({ ...q, before: sparse.older }, connected)
  expect(error.target).toBe('one/pane')
  expect(error.error).toBeTruthy()
  expect(JSON.stringify(error)).not.toContain('private')
})

const handle = 'e'.repeat(64)
const tool = { name: 'Bash', input: [{ kind: 'command', text: 'ls' }], state: 'ok', result: [] }

test('a tool row is read with the exact session and scope of its live or saved page', async () => {
  historyProfile()
  mock.session = 'first'
  mock.tool.mockReset().mockResolvedValueOnce(tool).mockRejectedValueOnce(Error('private path'))
  const q = { ...request, op: 'tool.get' as const, detail: handle, generation: await generation() }
  expect(await execute(q, connected)).toEqual({ id: request.id, tool })
  expect(mock.tool).toHaveBeenLastCalledWith('codex', 'first', 'private', handle)
  const failed = await execute(q, connected)
  expect(failed.error).toBeTruthy()
  expect(JSON.stringify(failed)).not.toContain('private')
  await expect(execute({ ...q, generation: 'old' }, connected)).rejects.toThrow()
  await expect(execute(q, connected, {})).rejects.toThrow()
  for (const detail of [undefined, '', handle + '0', handle.toUpperCase(), 'C:/private', null])
    await expect(execute({ ...q, detail: detail as string }, connected)).rejects.toThrow()
  for (const op of ['thread.get', 'pane.read', 'prompt.send', 'workspace.list'] as const)
    await expect(execute({ ...q, op }, connected)).rejects.toThrow()
  expect(mock.tool).toHaveBeenCalledTimes(2)
  // The conversation can change while the PC reads the file.
  mock.tool.mockImplementationOnce(async () => { mock.session = 'second'; return tool })
  await expect(execute(q, connected)).rejects.toThrow()

  historyProfile('private saved')
  const savedPane = await savedTarget()
  mock.tool.mockResolvedValueOnce(tool)
  expect((await execute({ ...savedPane, op: 'tool.get', detail: handle }, connected)).tool).toEqual(tool)
  expect(mock.tool).toHaveBeenLastCalledWith('codex', 'second', 'private saved', handle)
  let active = true
  mock.tool.mockImplementationOnce(async () => { active = false; return tool })
  await expect(execute({ ...savedPane, op: 'tool.get', detail: handle }, () => active)).rejects.toThrow()
})

test('native pages reject malformed or misplaced continuations before IPC or side effects', async () => {
  historyProfile()
  mock.session = 'first'
  const q = { ...request, op: 'thread.get' as const, generation: await generation() }
  for (const before of ['', 'a'.repeat(63), older + '0', older.toUpperCase(), older + '\n', 'x'.repeat(64), [older], null])
    await expect(execute({ ...q, before: before as string }, connected)).rejects.toThrow()
  await expect(execute({ ...q, before: older }, connected, {})).rejects.toThrow()
  for (const op of ['pane.read', 'workspace.list', 'prompt.send'] as const)
    await expect(execute({ ...q, op, before: older }, connected)).rejects.toThrow()
  await expect(execute({ ...list, before: older }, connected)).rejects.toThrow()
  await expect(execute({ ...await savedTarget(), op: 'session.resume', before: older }, connected)).rejects.toThrow()
  expect(mock.read).not.toHaveBeenCalled()
  expect(mock.screen).not.toHaveBeenCalled()
  expect(mock.listRecent).not.toHaveBeenCalled()
  expect(mock.create).not.toHaveBeenCalled()
  expect(mock.write).not.toHaveBeenCalled()
})

test.each(['session', 'account', 'agent'] as const)('rejects stale %s on the same spawn', async (field) => {
  mock.session = 'first'
  request.generation = await generation()
  mock[field] = field === 'agent' ? 'claude-code' : 'changed'
  for (const op of ['prompt.send', 'pane.read', 'pane.close', 'pane.create'] as const)
    await expect(execute({ ...request, op, lastPane: op === 'pane.close' ? true : undefined }, () => true)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
  expect(await generation()).not.toBe(request.generation)
  const fresh = { ...request, generation: await generation() }
  await execute(fresh, () => true)
  expect(mock.write).toHaveBeenLastCalledWith('secret', 'run1', '\r')
})
test('the first session ID and spawn of a new pane keep its target and any draft for it', async () => {
  mock.generation = ''
  const { generation: first, history } = await currentPane()
  expect(history).toBe(false)
  mock.generation = 'new'
  expect(await generation()).toBe(first)
  const before = useAppStore.getState()
  mock.session = 'captured'
  for (const update of mock.listeners) update(useAppStore.getState(), before)
  expect(await currentPane()).toMatchObject({ generation: first, history: true })
  await execute({ ...request, generation: first }, connected)
  expect(mock.write).toHaveBeenLastCalledWith('secret', 'new', '\r')
})

test.each(['next', '', 'polled'])('a session after the captured one never inherits the target: %s', async (kind) => {
  const first = await generation()
  // The store can report both changes between two polls.
  for (const id of ['captured', kind === 'polled' ? '' : kind, 'next']) {
    const before = useAppStore.getState()
    mock.session = id
    for (const update of mock.listeners) update(useAppStore.getState(), before)
    if (kind === 'polled') await currentPane()
  }
  expect(await generation()).not.toBe(first)
  await expect(execute({ ...request, generation: first }, connected)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
})

test.each(['pick', 'last'] as const)('an earlier conversation continued by %s replaces the target of the pane', async (how) => {
  mock.continues = how
  const first = await generation()
  expect(await generation()).toBe(first)
  mock.session = 'earlier'
  const next = await generation()
  expect(next).not.toBe(first)
  expect(await generation()).toBe(next)
  await expect(execute({ ...request, generation: first }, connected)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
})

test('a live conversation without a transcript is told apart from an unreadable one', async () => {
  historyProfile()
  const absent = { ...page, found: false, absent: true, messages: [] }
  mock.read.mockResolvedValue(['absent', absent])
  const w = snapshot()
  if (w.layout.type !== 'leaf') throw Error('expected one pane')
  for (const [ids, expected] of [
    [{ sessionId: 'new' }, true], [{ resumeSessionId: 'old' }, undefined],
    [{ sessionId: 'old', resumeSessionId: 'old' }, undefined], [{ sessionId: 'new', resumeSessionId: 'old' }, true],
  ] as const) {
    mock.workspaces = [{ ...w, layout: { ...w.layout, ...ids } }]
    const live = await execute({ ...request, op: 'thread.get', generation: await generation() }, connected)
    expect(live.page).toMatchObject({ found: false, absent: expected })
  }
  // A saved conversation had messages. Missing now means unavailable.
  mock.workspaces = []
  historyProfile('private saved')
  expect((await execute({ ...await savedTarget(), op: 'thread.get' }, connected)).page).toMatchObject({ found: false, absent: undefined })
})

test('drops transcript read across a same-spawn account change', async () => {
  historyProfile()
  mock.session = 'first'
  const q = { ...request, op: 'thread.get' as const, generation: await generation() }
  mock.read.mockImplementationOnce(async () => {
    mock.account = 'second'
    return ['version', { found: true, truncated: false, messages: [] }]
  })
  const cursor = { version: 'prior' }
  await expect(execute(q, connected, cursor)).rejects.toThrow()
  expect(cursor.version).toBeUndefined()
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
  expect(refreshed.action).toBeTruthy()
  expect(refreshed.action).not.toBe(q.action)
  expect(refreshed.input).toBe('wait')
  await expect(execute({ ...q, action: refreshed.action }, () => true)).rejects.toThrow()
  expect(mock.write).toHaveBeenCalledTimes(1)
  mock.since++
  const next = await currentPane()
  expect(next.question).toBe(mock.question)
  await execute({ ...q, text: mock.question, action: next.action }, () => true)
  expect(mock.write).toHaveBeenCalledTimes(2)
})

test.each(['codex', 'claude-code'])('steers a working %s without sending an interrupt', async (agent) => {
  mock.agent = agent
  mock.state = 'working'
  const { generation, action } = await currentPane()
  expect(action).toBeTruthy()
  await execute({ ...request, generation, action }, connected)
  expect(mock.write.mock.calls).toEqual([
    ['secret', 'run1', '\x1b[200~Hi<ESC>[201~\x1b[201~'],
    ['secret', 'run1', '\r'],
  ])
  expect(typing.getState().dirty.secret).toBeFalsy()
  expect((await currentPane()).action).toBe(action)
})

test.each([
  ['dirty', 'typing on the PC'], ['draft', 'unsent text'], ['composing', 'composing'],
  ['stale', 'task or selection changed'], ['bracketed', 'safe paste'], ['inactive', 'running agent'],
  ['manual', 'typing on the PC'], ['invalid', 'leading slash'],
])('working Codex reports a specific safe reason before any write for %s', async (cause, reason) => {
  mock.state = 'working'
  const q = { ...request, action: (await currentPane()).action }
  if (cause === 'dirty') typing.getState().noteInput('secret', 'a')
  if (cause === 'draft') mock.draft = true
  if (cause === 'composing') mock.composing = true
  if (cause === 'stale') q.action = 'forged'
  if (cause === 'bracketed') mock.bracketed = false
  if (cause === 'invalid') q.text = '/quit'
  if (cause === 'inactive') mock.aliveCheck.mockResolvedValueOnce(false)
  if (cause === 'manual') mock.aliveCheck.mockImplementationOnce(async () => {
    typing.getState().noteInput('secret', '\x1b[B')
    return true
  })
  await expect(execute(q, connected)).rejects.toThrow(reason)
  expect(mock.write).not.toHaveBeenCalled()
  expect(mock.reset).not.toHaveBeenCalled()
})

test.each([false, true])('Codex checks only the visible 44 columns after a shrink, visible change = %s', async changed => {
  const term = new Terminal({ allowProposedApi: true, cols: 80, rows: 24,
    windowsPty: { backend: 'conpty', buildNumber: 26300 } })
  const paint = (data: string) => new Promise<void>(resolve => term.write(data, resolve))
  try {
    // xterm keeps the old right edge of alternate-buffer rows. A multiline
    // paste moves the prompt up to a row that used to contain output.
    await paint('\x1b[?1049h\x1b[2;45Hold output\x1b[4;45Hold file name')
    term.resize(44, 24)
    const rule = '─'.repeat(44)
    const footer = '\r\n' + rule + '\r\n  ? for shortcuts'
    await paint('\x1b[4;1H' + rule + '\r\n› ' + footer + '\x1b[5;3H')
    mock.view = readRemoteScreen(term)
    const lines = ['Please check the proposed changes,', 'review the notes from the last run,',
      'write a short summary of the changes,', 'then tell me which tests passed.']
    const text = lines.join(' ')
    mock.write.mockImplementationOnce(async () => {
      await paint('\x1b[H' + rule + '\r\n› ' + lines.map(s => s.padEnd(42)).join('\r\n  ') + footer + '\x1b[5;35H')
      if (changed) await paint('\x1b[2;44HX\x1b[5;35H')
      mock.view = readRemoteScreen(term)
    })
    vi.useFakeTimers({ toFake: ['Date', 'performance'] })
    vi.mocked(sleep).mockImplementation(async ms => { vi.advanceTimersByTime(ms) })
    const send = execute({ ...request, text }, connected)
    if (changed) await expect(send).rejects.toMatchObject({ reason: 'pasted', check: 'draft' })
    else await send
    const paste = '\x1b[200~' + text + '\x1b[201~'
    expect(mock.write.mock.calls.map(call => call[2])).toEqual(changed ? [paste] : [paste, '\r'])
    expect(mock.view.rows.join('\n')).not.toContain('old output')
    expect(mock.view.plain(3)).not.toContain('old file name')
  } finally {
    vi.useRealTimers()
    const { sleep: real } = await vi.importActual<typeof import('./clock')>('./clock')
    vi.mocked(sleep).mockImplementation(real)
    term.dispose()
  }
})

test('working Codex ignores output and navigation before Send without relaxing guards across writes', async () => {
  mock.state = 'working'
  const action = (await currentPane()).action
  typing.getState().noteInput('secret', '\x1b[10;5R')
  show(['Working (21s · esc to interrupt)', '› Explain this codebase', '  ? for shortcuts'], 1)
  expect((await currentPane()).action).toBe(action)
  const text = 'Keep going with this part.\nThen check the result.'
  mock.write.mockImplementationOnce(() => show(['› Keep going with this part.', '  Then check the result.', '', '  ? for shortcuts'], 1))
  await execute({ ...request, action, text }, connected)
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~' + text.replace('\n', '\r') + '\x1b[201~', '\r'])
})

test('a message belongs to the conversation: tasks may start, end or change while it is sent', async () => {
  mock.state = 'working'
  await execute(request, connected) // typed while the phone still showed idle
  const steer = { ...request, action: (await currentPane()).action }
  mock.since++
  await execute(steer, connected)
  mock.aliveCheck.mockImplementationOnce(async () => {
    mock.since++
    return true
  }).mockImplementationOnce(async () => {
    mock.state = 'idle'
    mock.since++
    return true
  })
  await execute(steer, connected)
  expect(mock.write).toHaveBeenCalledTimes(6)
  expect(typing.getState().dirty.secret).toBeFalsy()
  // A token issued for a question never sends into the chat behind it.
  mock.question = 'Approve?'
  const asked = { ...request, action: (await currentPane()).action }
  mock.question = ''
  await expect(execute(asked, connected)).rejects.toThrow('task or selection changed')
  expect(mock.write).toHaveBeenCalledTimes(6)
})

test('an unknown status accepts a message only into the visible empty field', async () => {
  mock.state = 'unknown'
  expect(await currentPane()).toMatchObject({ phase: 'starting' })
  expect((await currentPane()).input).toBeUndefined()
  await expect(execute(request, connected)).rejects.toThrow('The PC cannot read the message field')
  expect(mock.write).not.toHaveBeenCalled()
  show(['› Explain this codebase', '', '  my status'])
  expect((await currentPane()).input).toBe('message')
  mock.write.mockImplementationOnce(() => show(['› Hi<ESC>[201~', '', '  my status']))
  await execute(request, connected)
  expect(mock.write).toHaveBeenCalledTimes(2)
  mock.alive = false
  expect(await currentPane()).toMatchObject({ phase: 'exited' })
})

test('an old dirty flag never blocks a field that is visibly empty', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    typing.getState().noteInput('secret', '1') // picked an entry of a menu
    expect(typing.getState().dirty.secret).toBe(true)
    await expect(execute(request, connected)).rejects.toThrow('typing on the PC')
    vi.advanceTimersByTime(1000)
    await execute(request, connected)
    expect(mock.write).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

test('reports a menu before the paste, after it and behind Enter, and an ignored Enter', async () => {
  mock.held = { kind: 'dialog', view: 'offer' }
  await expect(execute(request, connected)).rejects.toThrow('Not sent. A menu')
  expect(mock.write).not.toHaveBeenCalled()
  mock.held = undefined
  mock.write.mockImplementationOnce(() => { mock.held = { kind: 'dialog', view: 'offer' } })
  await expect(execute(request, connected)).rejects.toThrow('Enter was not sent. A menu opened')
  expect(mock.write).toHaveBeenCalledTimes(1)
  mock.held = undefined
  mock.write.mockReset()
  mock.write.mockImplementation((_id, _spawn, data: string) => {
    if (data === '\r') mock.held = { kind: 'dialog', view: 'offer' }
  })
  // Nobody can see where that Enter went, so nothing is claimed.
  await expect(execute(request, connected)).rejects.toThrow('Delivery uncertain. A menu opened')
  mock.held = undefined
  mock.write.mockReset()
  mock.stuck = true
  await expect(execute(request, connected)).rejects.toThrow('Enter was not accepted')
  expect((await currentPane()).draft).toMatchObject({ own: true })
}, 15000)

test('text left in the field can be sent or cleared from the phone, but only that text', async () => {
  let link = true
  mock.write.mockImplementationOnce(() => { link = false })
  await expect(execute(request, () => link)).rejects.toThrow('Enter was not sent')
  await expect(execute(request, connected)).rejects.toThrow('unsent text')
  const { draft } = await currentPane()
  expect(draft).toEqual({ id: expect.any(String), own: true })
  const finish = { ...request, text: undefined, op: 'draft.send' as const, draft: draft!.id }
  await expect(execute({ ...finish, draft: 'forged' }, connected)).rejects.toThrow('different now')
  await expect(execute({ ...request, draft: draft!.id }, connected)).rejects.toThrow()
  expect(mock.write).toHaveBeenCalledTimes(1)
  expect(await execute(finish, connected)).toEqual({ id: 'a', note: 'Sent to pane' })
  expect(mock.write).toHaveBeenLastCalledWith('secret', 'run1', '\r')
  expect((await currentPane()).draft).toBeUndefined()
  expect(typing.getState().dirty.secret).toBeFalsy()

  // Somebody else's text needs a confirmation, and is not offered while it is typed.
  mock.write.mockReset()
  mock.draft = true
  const typed = await currentPane()
  expect(typed.draft).toEqual({ id: expect.any(String) })
  typing.getState().noteInput('secret', 'a')
  expect((await currentPane()).draft).toBeUndefined()
  typing.getState().clearTyping('secret')
  const clear = { ...finish, op: 'draft.clear' as const, draft: (await currentPane()).draft!.id }
  await expect(execute(clear, connected)).rejects.toThrow('different now')
  mock.write.mockImplementation((_id, _spawn, data: string) => { if (data === '\x0b') mock.draft = false })
  mock.write.mock.calls.length = 0
  expect(await execute({ ...clear, confirmed: true }, connected)).toEqual({ id: 'a', note: 'Message field cleared' })
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x15'])
})

test('clearing a shell command also leaves the empty shell field', async () => {
  const at = (row: string) => show(['─────', row, '─────', '? for shortcuts'])
  at('! ls')
  mock.agent = 'claude-code'
  const { generation, draft } = await currentPane()
  mock.write.mockImplementation((_id, _spawn, data: string) => at(data === '\x7f' ? '❯' : '!'))
  await execute({ ...request, generation, text: undefined, op: 'draft.clear', draft: draft!.id, confirmed: true }, connected)
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x15', '\x7f'])
})

test('a field that cannot be cleared is reported, never claimed', async () => {
  show(['─────', '❯ stays', '─────', '? for shortcuts'])
  mock.agent = 'claude-code'
  const { generation, draft } = await currentPane()
  await expect(execute({
    ...request, generation, text: undefined, op: 'draft.clear', draft: draft!.id, confirmed: true,
  }, connected)).rejects.toThrow('Could not clear')
  expect(mock.write.mock.calls.map(call => call[2])).toEqual([...Array(3).fill('\x15'), ...Array(3).fill('\x0b')])
})

test.each(['codex', 'claude-code'])('blocked %s without a text field explicitly waits without side effects', async agent => {
  mock.agent = agent
  mock.state = 'blocked'
  const { action, input, question, generation } = await currentPane()
  expect(action).toBeTruthy()
  expect(input).toBe('wait')
  expect(question).toBeUndefined()
  await expect(execute({ ...request, generation, action }, connected))
    .resolves.toEqual({ id: request.id, waitingForInput: true })
  expect(mock.aliveCheck).toHaveBeenCalledWith('secret')
  expect(mock.write).not.toHaveBeenCalled()
  expect(mock.reset).not.toHaveBeenCalled()
  expect(typing.getState().dirty.secret).toBeFalsy()
})

function show(rows: string[], cursor = 0, choice?: RemoteScreen['choice']) {
  mock.view = {
    rows, cursor, cols: 100, choice,
    plain: i => rows[i].replace(' Type your answer (optional)', '').replace(' Explain this codebase', ''),
  }
}
function askClaude(selected: number, reply = 'Type something.', title = 'Which approach?') {
  show([
    '───────────────────────', ' ☐ Auth', title,
    (selected === 1 ? '❯' : ' ') + ' 1. JWT', '     Stateless tokens',
    (selected === 2 ? '❯' : ' ') + ' 2. Session', (selected === 3 ? '❯' : ' ') + ' 3. ' + reply,
    '───────────────────────', '  4. Chat about this', 'Enter to select · ↑/↓ to navigate · Esc to cancel',
  ], 0, [{ options: 2, multiSelect: false }])
}
function askCodex(reply = 'Type your answer (optional)') {
  show(['Question 1/1 (1 unanswered)', 'Share details.', '', '  › ' + reply, '', 'enter to submit answer | esc to interrupt'], 3)
}

for (const state of ['idle', 'working']) {
  test.each(['Codex permission', 'Codex trust', 'Codex question', 'Claude permission', 'Claude partial permission', 'Claude choice'])(
    'live menu veto protects ' + state + ' before paste and Enter for %s without waiting for a detector tick', async menu => {
      mock.agent = menu.startsWith('Codex') ? 'codex' : 'claude-code'
      mock.state = state
      const { action, generation } = await currentPane()
      const q = { ...request, generation, action }
      const replace = () => {
        if (menu === 'Codex permission') show(['Allow command?', '› 1. Yes', '  2. No', 'Press enter to confirm or esc to cancel'])
        if (menu === 'Codex trust') show(['> You are in example', 'Do you trust the contents of this directory?', '› 1. Yes', '  2. No'])
        if (menu === 'Codex question') askCodex()
        if (menu === 'Claude permission') show(['Do you want to proceed?', '❯ 1. Yes', '  2. No', 'Enter to confirm · Esc to cancel'])
        if (menu === 'Claude partial permission') show(['Bash command', 'Do you want to proceed?', '❯ Yes, allow once'], 2)
        if (menu === 'Claude choice') askClaude(1)
      }
      mock.aliveCheck.mockImplementationOnce(async () => { replace(); return true })
      await expect(execute(q, connected)).rejects.toThrow()
      expect(mock.write).not.toHaveBeenCalled()
      expect(mock.reset).not.toHaveBeenCalled()
      mock.view = undefined
      mock.write.mockImplementationOnce(replace)
      await expect(execute(q, connected)).rejects.toThrow('Enter was not sent')
      expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~Hi<ESC>[201~\x1b[201~'])
      expect(typing.getState().dirty.secret).toBe(true)
    },
  )

  test('live menu veto allows the verified outgoing numbered list while ' + state, async () => {
    mock.state = state
    show(['› Explain this codebase', '  95% context left'])
    const { action, generation } = await currentPane()
    mock.write.mockImplementationOnce(() => show(['› 1. Review', '  2. Test'], 1))
    await execute({ ...request, generation, action, text: '1. Review\n2. Test' }, connected)
    expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~1. Review\r2. Test\x1b[201~', '\r'])
    expect(typing.getState().dirty.secret).toBeFalsy()
  })

  test.each(['1. Yes\n2. No', '1. Review\n2. Test'])(
    'live menu veto refuses a real approval after paste while ' + state + ' even for matching labels %s', async text => {
      mock.state = state
      show(['› Explain this codebase', '  95% context left'])
      const { action, generation } = await currentPane()
      mock.write.mockImplementationOnce(() => show(['Allow command?', '› 1. Yes', '  2. No'], 2))
      await expect(execute({ ...request, generation, action, text }, connected)).rejects.toThrow('Enter was not sent')
      expect(mock.write).toHaveBeenCalledOnce()
      expect(typing.getState().dirty.secret).toBe(true)
    },
  )
}

test('a menu that arrived with the paste but is drawn later stops Enter', async () => {
  mock.state = 'working'
  const { action, generation } = await currentPane()
  // Received in time, but a hidden window has not parsed it yet.
  mock.drawn.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
    await new Promise(resolve => setTimeout(resolve, 1000))
    show(['Allow command?', '› 1. Yes', '  2. No', 'Press enter to confirm or esc to cancel'])
  })
  await expect(execute({ ...request, generation, action }, connected)).rejects.toThrow('Enter was not sent')
  expect(mock.write).toHaveBeenCalledOnce()
})

test('output that cannot be drawn in time refuses a message but not an interrupt', async () => {
  mock.state = 'working'
  const { action, generation } = await currentPane()
  mock.drawn.mockReturnValue(new Promise(() => {}))
  vi.mocked(sleep).mockResolvedValueOnce(undefined)
  await expect(execute({ ...request, generation, action }, connected)).rejects.toThrow('Not sent')
  expect(mock.write).not.toHaveBeenCalled()
  await execute({ id: 'stop', op: 'agent.interrupt', workspaceId: 'one', paneId: 'pane', generation, action }, connected)
  expect(mock.write).toHaveBeenLastCalledWith('secret', 'run1', '\x03')
})

test.each(['codex', 'claude-code'])('live menu veto ignores historical choices above a working %s composer', async agent => {
  mock.agent = agent
  mock.state = 'working'
  const { action, generation } = await currentPane()
  const transcript = ['Allow command?', '› 1. Yes', '  2. No', 'Press enter to confirm or esc to cancel',
    'Do you want to proceed? [y/n]', '❯ 1. Yes', '  2. No', 'Enter to confirm · Esc to cancel']
  const draw = (body: string) => {
    if (agent === 'codex') show([...transcript, 'Working (3s · esc to interrupt)', '› ' + body, '  95% context left'], 9)
    else show([...transcript, '─────────────────', '❯ ' + body, '─────────────────', '? for shortcuts'])
  }
  draw('')
  mock.write.mockImplementationOnce(() => draw('Please continue.'))
  await execute({ ...request, generation, action, text: 'Please continue.' }, connected)
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~Please continue.\x1b[201~', '\r'])
})
async function blockedRequest(text = 'my answer') {
  mock.state = 'blocked'
  const { action, generation } = await currentPane()
  return { ...request, action, generation, text }
}

test('a legacy highlighted answer cannot reopen as a form after reconnect before redraw', async () => {
  mock.agent = 'claude-code'
  mock.state = 'blocked'
  mock.questions = 20
  askClaude(1)
  const { generation, action, question } = await currentPane()
  const watch = { id: 'w', op: 'watch' as const, workspaceId: 'one', paneId: 'pane', generation, forms: true as const }
  const read = async () => (await execute({ id: 'i', op: 'workspace.list' }, connected, undefined, watch))
    .workspaces![0].panes[0].questionForm
  expect(await read()).toBeDefined()
  await execute({ ...request, op: 'agent.answer', generation, action, text: question }, connected)
  clearPeerCatalogs()
  expect(await read()).toBeUndefined()
  mock.questions++
  expect(await read()).toBeDefined()
})

test('only the selected Chat watch gets a form and can advance two pages in one blocked interval', async () => {
  mock.state = 'blocked'
  const draw = (page: number, slow = false) => show([
    '  Question ' + page + '/2 (' + (3 - page) + ' unanswered)', page === 1 ? 'First route?' : 'Second route?', '',
    (slow ? '    ' : '  › ') + '1. Fast  Direct.', (slow ? '  › ' : '    ') + '2. Slow  Includes stops.', '',
    '  tab to add notes | enter to submit ' + (page === 1 ? 'answer' : 'all'),
    '  ←/→ to navigate questions | esc to interrupt',
  ])
  draw(1)
  const { generation, questionForm } = await currentPane()
  expect(questionForm).toBeUndefined()
  const watch = { id: 'watch', op: 'watch' as const, workspaceId: 'one', paneId: 'pane', generation, forms: true as const }
  const read = async (target = watch) => (await execute({ id: 'inv', op: 'workspace.list' }, connected, undefined, target))
    .workspaces![0].panes[0]
  expect((await read({ ...watch, generation: 'old' })).questionForm).toBeUndefined()
  mock.state = 'idle'
  expect((await read()).questionForm).toBeUndefined()
  mock.state = 'blocked'
  const send = async (id: string) => {
    const { action, questionForm } = await read()
    expect(questionForm?.mode).toBe('single')
    const q = { ...watch, id: 'pick', op: 'question.submit' as const, action, agent: mock.agent,
      confirmed: true, formToken: questionForm!.token, answer: { ids: [id] } }
    const { forms: _forms, ...payload } = q
    await expect(execute({ ...payload, action: undefined }, connected)).rejects.toMatchObject({ reason: 'view' })
    const reply = await execute(payload, connected)
    await expect(execute(payload, connected)).rejects.toThrow()
    return reply.note
  }
  mock.write.mockImplementationOnce(() => draw(1, true)).mockImplementationOnce(() => draw(2))
    .mockImplementationOnce(() => show(['• Questions 2/2 answered', '  • First route?', '    answer: Slow',
      '  • Second route?', '    answer: Fast']))
  expect(await send('2')).toBe('Next question')
  expect(await send('1')).toBe('Submitted')
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[B', '\r', '\r'])
})

// A running Codex turn repaints the transcript and elapsed time above a
// wrapped side question on every watch tick, including between Down and Enter.
function sidePicker(seconds: number, second = false, label = 'Finish') {
  show(['• Working (' + seconds + 's · esc to interrupt)', '', '• Queued follow-up inputs', '',
    '  Hold the public installers or finish', '  this release?', '',
    (second ? '    ' : '  › ') + '1. Hold public installers until the', '       split',
    (second ? '  › ' : '    ') + '2. ' + label + ' as the last combined', '       release',
    '    3. Other', '', '  enter submit   ctrl+] skip', '  shift+→ main prompt'])
}

test('Codex side picker keeps the selected answer through background redraws and sends once', async () => {
  mock.state = 'blocked'
  sidePicker(1)
  const { generation } = await currentPane()
  const target = { workspaceId: 'one', paneId: 'pane', generation }
  const read = async () => (await execute({ id: 'list', op: 'workspace.list' }, connected, undefined,
    { ...target, id: 'watch', op: 'watch', forms: true })).workspaces![0].panes[0]
  const { questionForm, action } = await read()
  expect(questionForm?.options[1].label).toBe('Finish as the last combined release')
  sidePicker(2)
  expect((await read()).questionForm?.token).toBe(questionForm!.token)
  sidePicker(3)
  mock.write.mockImplementationOnce(() => sidePicker(4, true)).mockImplementationOnce(() =>
    show(['? Hold the public installers or finish this release?', '  • Finish as the last combined release']))
  const payload = { ...target, id: 'pick', op: 'question.submit' as const, action, agent: mock.agent,
    confirmed: true, formToken: questionForm!.token, answer: { ids: ['2'] } }
  expect((await execute(payload, connected)).note).toBe('Submitted')
  await expect(execute(payload, connected)).rejects.toThrow()
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[B', '\r'])
})

test('Live output Enter survives Codex timer updates but never a changed option or cursor', async () => {
  mock.state = 'blocked'
  sidePicker(1, true)
  const key = await menuRequest({ key: 'enter', confirmed: true })
  expect(key.view).toBeTruthy()
  sidePicker(2, false)
  await expect(execute(key, connected)).rejects.toMatchObject({ reason: 'view' })
  const next = await menuRequest({ key: 'enter', confirmed: true })
  sidePicker(3, false, 'Replace')
  await expect(execute(next, connected)).rejects.toMatchObject({ reason: 'view' })
  expect(mock.write).not.toHaveBeenCalled()
  const last = await menuRequest({ key: 'enter', confirmed: true })
  sidePicker(4, false, 'Replace')
  mock.write.mockImplementationOnce(() => show(['• Working']))
  await execute(last, connected)
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\r'])
})

function showSideQuestion(draft = '') {
  const rule = '─'.repeat(60)
  const rows = ['1 question', 'shift+← to answer', '• Running tools', rule, '› ' + (draft || 'Ask Codex to do anything'), rule,
    rule, 'GPT-6.3 Astra medium · weekly 75% left · 197K used · 23.9M', 'in · 55K out [Main] [default]',
    rule, '────────────────────────────', '← for agents · ? for shortcuts', '⚠ 1 warning  f2 to view']
  mock.state = evaluateManifest(codexManifest, {
    screen: rows.join('\n'), oscTitle: '[ ! ] Action Required | Project', oscProgress: '',
  }).state
  mock.view = { rows, cursor: 4, cols: 60, plain: i => !draft && i === 4 ? '›' : rows[i] }
}

test('a Codex side question leaves chat and attachments available under an Action Required title', async () => {
  showSideQuestion()
  const { action, generation, input, status } = await currentPane()
  expect({ status, input }).toEqual({ status: 'blocked', input: 'message' })
  const { handle } = await execute({ ...uploadRequest(), generation }, connected)
  const path = 'C:/scratch/picture.png'
  phone.save.mockResolvedValueOnce(path)
  const text = 'Check this'
  mock.write.mockImplementationOnce(() => showSideQuestion(text + ' "' + path + '"'))
  await execute({ ...request, generation, action, text, attachments: [handle!] }, connected)
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~Check this "' + path + '"\x1b[201~', '\r'])
})

test('a Codex side question permits interrupt at the verified empty chat box', async () => {
  showSideQuestion()
  const { action, generation } = await currentPane()
  await execute({ ...request, op: 'agent.interrupt', generation, action, text: undefined }, connected)
  expect(mock.write.mock.calls).toEqual([['secret', 'run1', '\x03']])
})

test('a Codex side question restores chat after a freeform answer without replaying it', async () => {
  askCodex()
  const answer = await blockedRequest()
  mock.write.mockImplementationOnce(() => askCodex(answer.text))
  await execute(answer, connected)
  expect(mock.write).toHaveBeenCalledTimes(2)
  // Stop simulating the Enter redraw and read the actual next screen.
  mock.write.mockClear()
  showSideQuestion()
  const next = await currentPane()
  expect(next.input).toBe('message')
  expect(next.action).toBeTruthy()
  expect(next.action).not.toBe(answer.action)
  await expect(execute(answer, connected)).rejects.toThrow()
  askCodex()
  expect((await currentPane()).input).toBe('wait')
  await expect(execute(answer, connected)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
  showSideQuestion()
  const { action, generation } = await currentPane()
  mock.write.mockImplementationOnce(() => showSideQuestion('Keep going'))
  await execute({ ...request, text: 'Keep going', action, generation }, connected)
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~Keep going\x1b[201~', '\r'])
})

test('a blocked Codex message field supports interrupt without relying on side question text', async () => {
  show(['› Explain this codebase', '? for shortcuts'])
  const { action, generation } = await blockedRequest()
  const q = { ...request, op: 'agent.interrupt' as const, generation, action, text: undefined }
  mock.requested = true
  mock.requestedAt = Date.now() - BLOCKED_FIELD_MS - 1
  await expect(execute(q, connected)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
  mock.requested = false
  await execute(q, connected)
  expect(mock.write.mock.calls).toEqual([['secret', 'run1', '\x03']])
})

test.each(['approval', 'menu', 'question', 'hook', 'draft', 'next turn'])(
  'a Codex side question interrupt stops at a new %s during redraw', async change => {
    showSideQuestion()
    const { action, generation } = await currentPane()
    mock.drawn.mockImplementationOnce(async () => {
      if (change === 'approval') show(['Allow command?', '› 1. Yes', '2. No'], 1)
      if (change === 'menu') show(['Select a model', '› 1. GPT', 'enter select · esc back'], 1)
      if (change === 'question') askCodex()
      if (change === 'hook') mock.requestedAt = Date.now()
      if (change === 'draft') showSideQuestion('local draft')
      if (change === 'next turn') mock.since++
    })
    await expect(execute({ ...request, op: 'agent.interrupt', generation, action, text: undefined }, connected)).rejects.toThrow()
    expect(mock.write).not.toHaveBeenCalled()
  })

test.each(['codex', 'claude-code'])('blocked %s sends at the real empty chat box and checks the paste', async agent => {
  mock.agent = agent
  const draw = (reply = '') => {
    if (agent === 'codex') show(['Do you want to proceed? [y/n]', '', '› ' + (reply || 'Explain this codebase'),
      '', '  gpt-5.5 high · 58% context left'], 2)
    else show(['─────────────────', '❯ ' + reply, '─────────────────', '? for shortcuts'])
  }
  draw()
  const q = await blockedRequest('Hi\x1b[201~')
  expect((await currentPane()).input).toBe('message')
  mock.write.mockImplementationOnce(() => draw('Hi<ESC>[201~'))
  await expect(execute(q, connected)).resolves.toEqual({ id: request.id, note: 'Sent to pane' })
  expect(mock.write.mock.calls).toEqual([
    ['secret', 'run1', '\x1b[200~Hi<ESC>[201~\x1b[201~'], ['secret', 'run1', '\r'],
  ])
  expect(typing.getState().dirty.secret).toBeFalsy()
})

test.each([1, 2, 3])('blocked Claude moves from option %i to the verified empty field, then submits only its own paste', async start => {
  mock.agent = 'claude-code'
  let selected = start
  askClaude(selected)
  const q = await blockedRequest()
  const pane = await currentPane()
  expect(pane.input).toBe('answer')
  expect(pane.question).toBe(start === 3 ? undefined : mock.view!.rows.join('\n'))
  mock.write.mockImplementation(async (_id, _spawn, data: string) => {
    if (data === '\x1b[B') askClaude(++selected)
    if (data.includes('[200~')) askClaude(selected, q.text)
    await currentPane() // a concurrent watch observes every highlight change
  })
  await expect(execute(q, connected)).resolves.toEqual({ id: q.id, note: 'Sent to pane' })
  expect(mock.write.mock.calls.map(call => call[2])).toEqual([
    ...Array(3 - start).fill('\x1b[B'), '\x1b[200~my answer\x1b[201~', '\r',
  ])
  expect(mock.aliveCheck).toHaveBeenCalledTimes(5 - start)
  expect(mock.reset).toHaveBeenCalledOnce()
  askClaude(1)
  expect((await currentPane()).question).toBeUndefined()
  await expect(execute(q, connected)).rejects.toThrow()
})

test('blocked Codex submits freeform text but never adds notes to a highlighted choice', async () => {
  show(['Question 1/1 (1 unanswered)', 'Which?', '› 1. Yes', '  2. No', '› Add notes',
    'tab or esc to clear notes | enter to submit answer'], 4)
  const mixed = await blockedRequest()
  await expect(execute(mixed, connected)).resolves.toEqual({ id: request.id, waitingForInput: true })
  expect(mock.write).not.toHaveBeenCalled()
  askCodex()
  const q = await blockedRequest()
  expect((await currentPane()).input).toBe('answer')
  expect(q.action).not.toBe(mixed.action)
  await expect(execute(mixed, connected)).rejects.toThrow()
  mock.write.mockImplementationOnce(() => askCodex(q.text))
  await expect(execute(q, connected)).resolves.toEqual({ id: q.id, note: 'Sent to pane' })
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~my answer\x1b[201~', '\r'])
})

test('blocked Claude waits before navigation when the complete answer cannot be read back', async () => {
  mock.agent = 'claude-code'
  askClaude(1)
  const q = await blockedRequest('a'.repeat(361))
  const original = await currentPane()
  await expect(execute(q, connected)).resolves.toEqual({ id: q.id, waitingForInput: true })
  expect(mock.write).not.toHaveBeenCalled()
  expect(mock.reset).not.toHaveBeenCalled()
  expect(await currentPane()).toEqual(original)
  await execute({ ...q, op: 'agent.answer', text: original.question }, connected)
  expect(mock.write.mock.calls).toEqual([['secret', 'run1', '\r']])
})

test('blocked Claude follows delayed redraws without retrying Down or accepting overlapping confirmation', async () => {
  mock.agent = 'claude-code'
  askClaude(2)
  const q = await blockedRequest('Please keep the two approaches separate and explain how they compare.')
  const question = (await currentPane()).question
  mock.write.mockImplementationOnce(async () => {
    await expect(execute({ ...q, op: 'agent.answer', text: question }, connected)).rejects.toThrow()
    await expect(execute(q, connected)).rejects.toThrow()
    setTimeout(() => askClaude(3), 130)
  }).mockImplementationOnce(() => {
    askClaude(3, 'Please keep the two approaches')
    mock.view!.rows.splice(7, 0, '     separate and explain how they compare.')
  })
  await expect(execute(q, connected)).resolves.toEqual({ id: q.id, note: 'Sent to pane' })
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[B', '\x1b[200~' + q.text + '\x1b[201~', '\r'])
})

test.each(['navigation', 'paste', 'submit'])('blocked %s acknowledgement failures are never retried or parked', async stage => {
  mock.agent = 'claude-code'
  askClaude(2)
  const q = await blockedRequest()
  mock.write.mockImplementation((_id, _spawn, data: string) => {
    if (data === '\x1b[B') askClaude(3)
    else if (data.includes('[200~')) askClaude(3, q.text)
    const written = data === '\x1b[B' ? 'navigation' : data === '\r' ? 'submit' : 'paste'
    if (written === stage) throw Error('uncertain')
  })
  const expected = stage === 'navigation' ? 'selection may have moved' : stage === 'paste' ? 'Enter was not sent' : 'Delivery uncertain'
  await expect(execute(q, connected)).rejects.toThrow(expected)
  expect(mock.write).toHaveBeenCalledTimes(stage === 'navigation' ? 1 : stage === 'paste' ? 2 : 3)
  expect(!!typing.getState().dirty.secret).toBe(stage !== 'navigation')
  if (stage === 'submit') {
    askClaude(1)
    expect((await currentPane()).question).toBeUndefined()
  }
})

test.each(['navigation', 'paste'])('blocked %s rechecks the expected successor after liveness', async stage => {
  mock.agent = 'claude-code'
  askClaude(stage === 'navigation' ? 2 : 3)
  const q = await blockedRequest()
  mock.write.mockImplementationOnce(() => askClaude(3, stage === 'navigation' ? undefined : q.text))
  mock.aliveCheck.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
    askClaude(3, stage === 'navigation' ? undefined : 'changed')
    if (stage === 'navigation') askClaude(1)
    return true
  })
  await expect(execute(q, connected)).rejects.toThrow()
  expect(mock.aliveCheck).toHaveBeenCalledTimes(2)
  expect(mock.write).toHaveBeenCalledOnce()
})

test('blocked menus without bracketed paste can wait, while a text write still fails closed', async () => {
  mock.bracketed = false
  show(['Allow command?', '› 1. Yes', '  2. No', 'Press enter to confirm or esc to cancel'])
  const q = await blockedRequest()
  expect(await execute(q, connected)).toEqual({ id: q.id, waitingForInput: true })
  askCodex()
  await expect(execute(await blockedRequest(), connected)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
})

test('blocked menus still validate input, current interval, revision, liveness and consent before waiting', async () => {
  show(['Do you trust the contents of this directory?', '› 1. Yes', '  2. No', 'Press enter to confirm or esc to cancel'])
  const q = await blockedRequest()
  for (const text of ['', ' ', '\x00', '\x01 /quit', 'x'.repeat(MAX_PROMPT_LENGTH + 1)])
    await expect(execute({ ...q, text }, connected)).rejects.toThrow()
  await expect(execute({ ...q, action: undefined }, connected)).rejects.toThrow()
  mock.since++
  await expect(execute(q, connected)).rejects.toThrow()
  q.action = (await currentPane()).action
  typing.getState().noteInput('secret', '\x1b[B')
  await expect(execute(q, connected)).rejects.toThrow()
  q.action = (await currentPane()).action
  mock.aliveCheck.mockResolvedValueOnce(false)
  await expect(execute(q, connected)).rejects.toThrow()
  let active = true
  mock.aliveCheck.mockImplementationOnce(async () => { active = false; return true })
  await expect(execute(q, () => active)).rejects.toThrow()
  mock.aliveCheck.mockImplementationOnce(async () => { askCodex(); return true })
  await expect(execute(q, connected)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
  expect(mock.reset).not.toHaveBeenCalled()
})

test.each(['dirty', 'composing', 'exited', 'session', 'interval'])('blocked wait refuses %s during liveness', async change => {
  mock.session = 'old'
  const q = await blockedRequest()
  mock.aliveCheck.mockImplementationOnce(async () => {
    if (change === 'dirty') typing.getState().markDraft('secret', Date.now())
    if (change === 'composing') mock.composing = true
    if (change === 'exited') mock.alive = false
    if (change === 'session') mock.session = 'changed'
    if (change === 'interval') mock.since++
    return true
  })
  await expect(execute(q, connected)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
})

test.each(['same', 'skip', 'question', 'hook', 'menu', 'manual', 'revoked', 'spawn'])(
  'blocked Claude navigation stops after a single Down on %s and never claims waiting', async change => {
    mock.agent = 'claude-code'
    askClaude(1)
    const q = await blockedRequest()
    let active = true
    mock.write.mockImplementationOnce(() => {
      if (change !== 'same') askClaude(change === 'skip' ? 3 : 2, undefined, change === 'question' ? 'Other?' : undefined)
      if (change === 'hook') mock.view!.choice = undefined
      if (change === 'menu') show(['Do you want to proceed?', '❯ 1. Yes', '  2. No', 'Enter to confirm · Esc to cancel'])
      if (change === 'manual') typing.getState().noteInput('secret', '\x1b[B')
      if (change === 'revoked') active = false
      if (change === 'spawn') mock.generation = 'run2'
    })
    await expect(execute(q, () => active)).rejects.toThrow()
    expect(mock.write.mock.calls).toEqual([['secret', 'run1', '\x1b[B']])
    expect(mock.reset).not.toHaveBeenCalled()
  },
)

test.each(['unread', 'wrong', 'permission', 'bracketed', 'composing', 'manual', 'interval', 'agent', 'session', 'inactive', 'dead'])(
  'blocked free text keeps the draft and refuses Enter on %s after paste', async change => {
    askCodex()
    mock.session = 'old'
    const q = await blockedRequest()
    let active = true
    mock.write.mockImplementationOnce(() => {
      if (change !== 'unread') askCodex(change === 'wrong' ? 'other answer' : q.text)
      if (change === 'permission') show(['Allow command?', '› 1. Yes', '  2. No', 'Press enter to confirm or esc to cancel'])
      if (change === 'bracketed') mock.bracketed = false
      if (change === 'composing') mock.composing = true
      if (change === 'manual') typing.getState().noteInput('secret', '\x1b[B')
      if (change === 'interval') mock.since++
      if (change === 'agent') mock.agent = 'claude-code'
      if (change === 'session') mock.session = 'new'
      if (change === 'inactive') active = false
      if (change === 'dead') mock.alive = false
    })
    await expect(execute(q, () => active)).rejects.toThrow()
    expect(mock.write.mock.calls).toEqual([['secret', 'run1', '\x1b[200~my answer\x1b[201~']])
    expect(typing.getState().dirty.secret).toBe(true)
  },
)

test.each(['idle', 'working', 'blocked'])('finishes a verified paste across a new %s interval, unless a question took the field', async (state) => {
  mock.state = 'working'
  const steer = { ...request, action: (await currentPane()).action }
  mock.write.mockImplementationOnce(() => {
    mock.state = state
    mock.since++
  })
  const sent = execute(steer, connected)
  if (state === 'blocked') await expect(sent).rejects.toThrow('Enter was not sent')
  else await sent
  expect(mock.write).toHaveBeenCalledTimes(state === 'blocked' ? 1 : 2)
  expect(!!typing.getState().dirty.secret).toBe(state === 'blocked')
})

test('interrupt is bound to the observed working interval without rotating conversation identity', async () => {
  mock.state = 'working'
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
describe('all-profile resume catalog', () => {
  const sessionId = '01a50c20-b435-7012-a900-1a944890c006'
  const entry = { agentId: 'codex', sessionId, title: 'Planning', updatedAtMs: 99,
    accountIds: ['private-id'], ownerAccountId: 'private-id', historyId: 'private-history', revision: 'private-revision' }
  const query = { ...list, forSplit: true, resumeQuery: {} }
  beforeEach(() => {
    clock += 300000
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    mock.listCatalog.mockReset().mockResolvedValue({ sessions: [entry], omitted: [] })
    mock.verifyResume.mockReset().mockResolvedValue(true)
    mock.verifyCopy.mockReset().mockResolvedValue(true)
    mock.transferResume.mockReset().mockResolvedValue(true)
    mock.readRecent.mockReset().mockResolvedValue(thread)
    mock.split.mockReturnValue({ workspaceId: 'one', paneId: 'new' })
  })
  test('searches closed profiles beyond both legacy limits and keeps cursors local', async () => {
    const accounts = Array.from({ length: 6 }, (_, i) =>
      ({ agentId: 'codex' as const, id: 'private-' + i, name: 'Work ' + i, configDir: 'private-dir-' + i }))
    useAgentAccountsStore.setState({ accounts })
    const choices = await codexChoices()
    const sessions = Array.from({ length: 44 }, (_, i) => ({ ...entry,
      sessionId: sessionId.slice(0, -3) + String(i).padStart(3, '0'), updatedAtMs: 100 - i,
      historyId: 'private-' + i, accountIds: ['private-5'], ownerAccountId: 'private-5', title: i === 43 ? 'Needle' : 'Other' }))
    mock.listCatalog.mockResolvedValueOnce({ sessions, omitted: [{ reason: 'oversized', sessionId }], cursor: 'private-native-cursor' })
      .mockResolvedValueOnce({ sessions: [], omitted: [] })
    const first = await execute(query, connected)
    expect(mock.listCatalog).toHaveBeenCalledWith('private path', expect.arrayContaining([
      { agentId: 'codex', accountId: 'private-5' }, { agentId: 'claude-code', accountId: undefined }
    ]), undefined, true)
    expect(first.recent).toHaveLength(40)
    expect(first.resumeProgress).toMatchObject({ scanned: 45, skipped: 1, complete: false })
    expect(first.note).toMatch(/large/i)
    expect(JSON.stringify(first)).not.toMatch(/private|01a50c20/)
    const next = { ...query, resumeQuery: { cursor: first.resumeProgress!.cursor! } }
    await expect(execute({ ...next, resumeQuery: { ...next.resumeQuery, search: 'other' } }, connected)).rejects.toThrow()
    const second = await execute(next, connected)
    expect(second.recent).toHaveLength(4)
    expect(second.resumeProgress?.complete).toBe(true)
    await expect(execute(next, connected)).rejects.toThrow()
    const found = await execute({ ...query, resumeQuery: { search: 'NEEDLE', account: choices[6] } }, connected)
    expect(found.recent).toEqual([expect.objectContaining({ name: 'Needle', account: choices[6] })])
    expect(mock.listCatalog).toHaveBeenCalledTimes(2)
    await expect(execute({ ...query, resumeQuery: { account: 'private-5' } }, connected)).rejects.toThrow()
  })
  test('retains shared membership and divergent copies at equal timestamps', async () => {
    const [def, named] = await codexChoices()
    mock.listCatalog.mockResolvedValueOnce({ omitted: [], sessions: [
      entry, { ...entry, accountIds: [null], revision: 'private-default' },
      { ...entry, historyId: 'other', title: 'Fork', accountIds: [null], ownerAccountId: null }
    ] })
    const reply = await execute(query, connected)
    expect(reply.recent).toHaveLength(2)
    const shared = reply.recent!.find(s => s.name === 'Planning')!
    expect(shared.accounts).toEqual(expect.arrayContaining([def, named]))
    expect(shared.account).toBe(named)
    expect(reply.recent!.find(s => s.name === 'Fork')!.account).toBe(def)
    expect((await execute({ ...query, resumeQuery: { account: named } }, connected)).recent).toHaveLength(1)
  })
  test('bounds sparse searches and never extends a prior selection when reading another page', async () => {
    let page = 0
    mock.listCatalog.mockImplementation(async () => {
      page++
      const sessions = page === 7 ? [entry] : []
      return { sessions, omitted: [], cursor: 'native-' + page }
    })
    const scan = (cursor?: string) => execute({ ...query, resumeQuery: { search: 'plan', cursor } }, connected)
    const first = await scan()
    expect(first.recent).toEqual([])
    expect(page).toBe(3)
    clock += 110000
    const second = await scan(first.resumeProgress!.cursor)
    expect(page).toBe(6)
    clock += 110000
    const match = await scan(second.resumeProgress!.cursor)
    expect(match.recent).toHaveLength(1)
    expect(match.resumeProgress!.remainingMs).toBe(120000)
    clock += 100000
    const later = await scan(match.resumeProgress!.cursor)
    expect(later.resumeProgress!.remainingMs).toBe(20000)
    clock += 20000
    await expect(execute({ ...list, op: 'thread.get', recentId: match.recent![0].id }, connected)).rejects.toThrow()
    await expect(scan(later.resumeProgress!.cursor)).rejects.toThrow()
  })
  test('stops scanning after slow native work and invalidates earlier handles on explicit refresh', async () => {
    mock.listCatalog.mockImplementationOnce(async () => {
      clock += 1000
      return { sessions: [], omitted: [], cursor: 'native' }
    })
    const first = await execute(query, connected)
    expect(mock.listCatalog).toHaveBeenCalledOnce()
    const reply = await execute({ ...query, resumeQuery: { cursor: first.resumeProgress!.cursor } }, connected)
    expect(reply.recent).toHaveLength(1)
    clock += 3000
    const fresh = await execute({ ...query, resumeQuery: { refresh: true } }, connected)
    expect(fresh.recent![0].id).not.toBe(reply.recent![0].id)
    await expect(execute({ ...list, op: 'thread.get', recentId: reply.recent![0].id }, connected)).rejects.toThrow()
  })
  test('offers an active pane with its generation but never a launch handle for it', async () => {
    mock.account = mock.bound = 'private-id'
    mock.session = sessionId
    const pane = await currentPane()
    const item = (await execute(query, connected)).recent![0]
    expect(item.open).toEqual({ workspaceId: 'one', paneId: 'pane', generation: pane.generation })
    await expect(execute({ ...list, op: 'thread.get', recentId: item.id }, connected)).rejects.toThrow()
    expect(mock.readRecent).not.toHaveBeenCalled()
  })
  test('binds previews and tool reads to the selected revision and invalidates preview handles on a new filter', async () => {
    const item = (await execute(query, connected)).recent![0]
    const open = { ...list, op: 'thread.get' as const, recentId: item.id }
    await execute(open, connected)
    expect(mock.readRecent).toHaveBeenCalledWith('private path', 'codex', sessionId, 'private-id', undefined, 'private-revision')
    const detail = 'a'.repeat(64)
    mock.recentTool.mockResolvedValueOnce({ state: 'ok', result: [] })
    await execute({ ...open, op: 'tool.get', detail }, connected)
    expect(mock.recentTool).toHaveBeenCalledWith('private path', 'codex', sessionId, 'private-id', detail, 'private-revision')
    await expect(execute({ ...open, op: 'session.resume' }, connected)).rejects.toThrow()
    await execute({ ...query, resumeQuery: { agent: 'codex' } }, connected)
    await expect(execute(open, connected)).rejects.toThrow()
  })
  test.each(['launch', 'expired', 'unavailable', 'active', 'detached', 'removed', 'logout', 'replaced', 'disconnect', 'file'])(
    'rechecks the exact launch rights at commit (%s)', async mode => {
      const statuses = { 'codex:private-id': { identity: 'test', state: 'connected' as const } }
      useAgentAccountsStore.setState({ statuses })
      const item = (await execute(query, connected)).recent![0]
      const q = { ...list, op: 'session.split' as const, agent: item.agent, account: item.account,
        recentId: item.id, paneId: 'pane', generation: await generation() }
      let online = true
      mock.verifyResume.mockImplementationOnce(async () => {
        if (mode === 'expired') clock += 300000
        if (mode === 'unavailable') useAgentAvailabilityStore.setState({ availability: { codex: false } })
        if (mode === 'active') mock.session = sessionId
        if (mode === 'detached') mock.detached.mockResolvedValue([{ terminalId: 'other' }])
        if (mode === 'removed') useAgentAccountsStore.setState({ accounts: [] })
        if (mode === 'logout') useAgentAccountsStore.setState({ statuses: {} })
        if (mode === 'replaced') mock.generation = 'run2'
        if (mode === 'disconnect') online = false
        return mode !== 'file'
      })
      if (mode === 'launch') {
        expect((await execute(q, connected)).created?.paneId).toBe('new')
        expect(mock.verifyResume).toHaveBeenCalledWith('private path', 'codex', sessionId, 'private-id', entry.revision, true)
        expect(mock.split).toHaveBeenCalledWith('pane', 'horizontal', 'codex', 'one', { accountId: 'private-id' }, 'pane', sessionId)
        await expect(execute(q, connected)).rejects.toThrow()
        expect(mock.split).toHaveBeenCalledOnce()
      } else {
        await expect(execute(q, () => online)).rejects.toThrow()
        expect(mock.split).not.toHaveBeenCalled()
      }
      expect(mock.transferResume).not.toHaveBeenCalled()
      useAgentAccountsStore.setState({ statuses: {} })
    })
  test.each(['ok', 'unconfirmed', 'revoked', 'changed copy', 'failed'])(
    'gates cross-account transfers on confirmation and verifies the result (%s)', async mode => {
      const [def] = await codexChoices()
      const item = (await execute(query, connected)).recent![0]
      const q = { ...list, op: 'session.split' as const, agent: item.agent, account: def, recentId: item.id,
        paneId: 'pane', generation: await generation(), confirmed: mode === 'unconfirmed' ? undefined : true }
      mock.transferResume.mockImplementationOnce(async (_folder, _session, _to, valid) => {
        if (mode === 'revoked') mock.generation = 'run2'
        return valid() && mode !== 'failed'
      })
      if (mode === 'changed copy') mock.verifyCopy.mockResolvedValueOnce(false)
      if (mode === 'ok') {
        expect((await execute(q, connected)).created?.paneId).toBe('new')
        expect(mock.transferResume).toHaveBeenCalledWith('private path', { agentId: 'codex', sessionId,
          accountId: 'private-id', revision: 'private-revision' }, undefined, expect.any(Function))
        expect(mock.verifyCopy).toHaveBeenCalledWith('private path', 'codex', sessionId, undefined, 'private-history', true)
        expect(mock.split).toHaveBeenCalledWith('pane', 'horizontal', 'codex', 'one', {}, 'pane', sessionId)
      } else {
        await expect(execute(q, connected)).rejects.toThrow()
        expect(mock.split).not.toHaveBeenCalled()
        if (mode === 'unconfirmed') expect(mock.transferResume).not.toHaveBeenCalled()
      }
    })
  test.each([true, false])('requires an explicit choice on a shared history without a verified owner (%s)', async confirmed => {
    mock.listCatalog.mockResolvedValueOnce({ omitted: [], sessions: [{ ...entry, ownerAccountId: undefined, accountIds: [null, 'private-id'] }] })
    const [, named] = await codexChoices()
    const item = (await execute(query, connected)).recent![0]
    expect(item.shared).toBe(true)
    expect(item.account).toBeUndefined()
    const q = { ...list, op: 'session.split' as const, agent: item.agent, account: named, recentId: item.id,
      paneId: 'pane', generation: await generation(), confirmed: confirmed || undefined }
    if (confirmed) expect((await execute(q, connected)).created?.paneId).toBe('new')
    else await expect(execute(q, connected)).rejects.toThrow()
    expect(mock.transferResume).not.toHaveBeenCalled()
  })
})
afterEach(() => {
  clearPeerCatalogs()
  vi.restoreAllMocks()
})
test.each(['success', 'wrong account', 'changed pane', 'disconnected', 'expired', 'already open'])(
  'resume in a new pane verifies the original profile and destination: %s', async reason => {
    clock += 300000
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const sessionId = '01a50c20-b435-7012-a900-1a944890c006'
    mock.account = mock.bound = 'private-id'
    mock.listRecent.mockResolvedValue([{ ...recent, sessionId }])
    mock.readRecent.mockResolvedValue(thread)
    const [other, named] = await codexChoices()
    const p = await currentPane()
    const data = await execute({ ...list, forSplit: true }, connected)
    const item = data.recent![0]
    expect(item.account).toBe(named)
    expect(JSON.stringify(data)).not.toContain(sessionId)
    const q = { ...list, op: 'session.split' as const, agent: item.agent, recentId: item.id,
      account: reason === 'wrong account' ? other : named, paneId: p.id, generation: p.generation }
    let live = true
    mock.detached.mockImplementationOnce(async () => {
      if (reason === 'changed pane') mock.generation = 'run2'
      if (reason === 'disconnected') live = false
      if (reason === 'expired') clock += 300000
      return reason === 'already open' ? [{ terminalId: 'other' }] : []
    })
    const created = { workspaceId: 'one', paneId: 'new' }
    mock.split.mockReturnValue(created)
    if (reason === 'success') {
      expect(await execute(q, () => live)).toEqual({ id: q.id, created })
      expect(mock.split).toHaveBeenCalledWith('pane', 'horizontal', 'codex', 'one', { accountId: 'private-id' }, 'pane', sessionId)
      await expect(execute(q, connected)).rejects.toThrow()
      expect(mock.split).toHaveBeenCalledOnce()
    } else {
      await expect(execute(q, () => live)).rejects.toThrow()
      expect(mock.split).not.toHaveBeenCalled()
    }
    expect(mock.create).not.toHaveBeenCalled()
  })

async function listOne() {
  clock += 300000
  vi.spyOn(Date, 'now').mockImplementation(() => clock)
  mock.listRecent.mockResolvedValue([recent])
  mock.readRecent.mockResolvedValue(thread)
  const data = await execute(list, () => true)
  return { ...list, op: 'thread.get' as const, recentId: data.recent![0].id }
}
test.each(['success', 'draft', 'busy', 'queued', 'turn', 'profile', 'spawn', 'missing confirmation', 'no preview'])(
  'resume in pane validates the preview and the same idle target after IPC: %s', async reason => {
    clock += 300000
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const sessionId = '01a50c20-b435-7012-a900-1a944890c006'
    mock.resumePane.mockReset()
    mock.account = mock.bound = 'private-id'
    mock.listRecent.mockResolvedValue([{ ...recent, sessionId }])
    mock.readRecent.mockResolvedValue(thread)
    const p = await currentPane()
    const destination = { ...list, paneId: p.id, generation: p.generation, action: p.resumeHere }
    expect(destination.action).toBeTruthy()
    const data = await execute(destination, connected)
    expect(mock.listRecent).toHaveBeenCalledWith('private path', 'codex', 'private-id')
    const recentId = data.recent![0].id
    if (reason !== 'no preview') await execute({ ...list, op: 'thread.get', recentId }, connected)
    const resume = { ...destination, op: 'pane.resume' as const, recentId, confirmed: reason !== 'missing confirmation' }
    mock.detached.mockImplementationOnce(async () => {
      if (reason === 'draft') mock.draft = true
      if (reason === 'queued') queuedScreen('codex')
      if (reason === 'busy') mock.state = 'working'
      if (reason === 'turn') mock.since++
      if (reason === 'profile') mock.bound = 'other'
      if (reason === 'spawn') mock.generation = 'run2'
      return []
    })
    try {
      if (reason === 'success') {
        await execute(resume, connected)
        expect(mock.resumePane).toHaveBeenCalledWith('one', 'pane', sessionId)
        // The first conversation ID normally keeps the draft identity. An
        // explicit resume must retire it before the renderer restarts.
        mock.session = sessionId
        expect((await currentPane()).generation).toBeUndefined()
        await expect(execute({ ...request, op: 'slash.send', slash: p.slash, agent: 'codex', text: '/model' },
          connected)).rejects.toThrow()
        expect(mock.write).not.toHaveBeenCalled()
        mock.generation = 'run2'
        const restarted = await currentPane()
        expect(restarted.generation).toBeTruthy()
        expect(restarted.generation).not.toEqual(p.generation)
        await expect(execute(resume, connected)).rejects.toThrow()
        expect(mock.resumePane).toHaveBeenCalledTimes(1)
      } else {
        await expect(execute(resume, connected)).rejects.toThrow()
        expect(mock.resumePane).not.toHaveBeenCalled()
      }
      expect(mock.create).not.toHaveBeenCalled()
    } finally {
      mock.bound = 'private-id'
    }
  },
)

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
  expect(mock.readRecent).toHaveBeenCalledWith('private path', 'codex', 'hidden-id', 'private', undefined)
  expect(mock.create).toHaveBeenCalledWith({
    cwd: 'private path', background: true, terminalCount: 0, agentIds: [],
    resumePanes: [{ cwd: 'private path', sessionId: 'hidden-id', agentId: 'codex', accountId: 'private' }],
  })
  await expect(execute(q, () => true)).rejects.toThrow()
})
test.each(['disconnect', 'membership', 'profile change', 'folder', 'opened', 'new scan', 'inactive'])(
  'an expired preview drops a continuation on %s during IPC', async (change) => {
    mock.account = 'private-id'
    const q = await listOne()
    mock.readRecent.mockResolvedValueOnce(page)
    expect((await execute(q, connected)).page).toEqual(page)
    clock += 300000
    let active = true
    mock.readRecent.mockImplementationOnce(async () => {
      const state = useAppStore.getState()
      if (change === 'disconnect') clearPeerCatalogs()
      if (change === 'membership') mock.account = 'another'
      if (change === 'profile change') {
        const { accounts } = useAgentAccountsStore.getState()
        useAgentAccountsStore.setState({ accounts: [{ ...accounts[0], configDir: 'different' }] })
        useAgentAccountsStore.setState({ accounts })
      }
      if (change === 'folder') mock.workspaces = [{ ...snapshot(), cwd: 'another' }]
      if (change === 'opened') mock.session = recent.sessionId
      if (change === 'new scan') await execute(list, connected)
      if (change === 'inactive') active = false
      for (const listener of mock.listeners) listener(useAppStore.getState(), state)
      mock.account = 'private-id'
      mock.session = ''
      mock.workspaces = undefined
      return { ...page, older: 'c'.repeat(64) }
    })
    const earlier = { ...q, before: older }
    await expect(execute(earlier, () => active)).rejects.toThrow()
    await expect(execute(earlier, connected)).rejects.toThrow()
    expect(mock.readRecent).toHaveBeenLastCalledWith('private path', 'codex', 'hidden-id', 'private-id', older)
    expect(mock.readRecent).toHaveBeenCalledTimes(2)
  },
)

test('recent names apply the same private label checks as live and saved conversations', async () => {
  const titles = ['◑  Billing   changes', 'C:/OTHER/repo', '/home/another', 'Fix PRIVATE', '01A29081', 'Queued']
  mock.listRecent.mockResolvedValue(titles.map((title, i) => ({
    title, sessionId: '01a29081-7c1d-4e0a-9b2f-1a2b3c4d5e6' + i, updatedAtMs: titles.length - i,
  })))
  clock += 300000
  vi.spyOn(Date, 'now').mockImplementation(() => clock)
  const result = await execute(list, connected)
  expect(result.recent?.map(r => r.name)).toEqual([
    'Billing changes', 'codex', 'codex', 'codex', 'codex', 'codex',
  ])
})
test.each(['disconnect', 'membership', 'opened', 'missing', 'expired'])('rejects stale recent resume: %s', async (reason) => {
  const q = await listOne()
  mock.readRecent.mockImplementationOnce(async () => {
    const before = useAppStore.getState()
    if (reason === 'disconnect') clearPeerCatalogs()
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
  await expect(execute({ ...q, before: 'invalid' }, connected)).rejects.toThrow()
  await expect(execute({ ...q, op: 'session.resume', before: older }, connected)).rejects.toThrow()
  await expect(execute({ ...q, op: 'session.list', before: older }, connected)).rejects.toThrow()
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
  const q = { ...await savedTarget(0), op: 'session.resume' as const }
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
  const reply = await execute(list, () => true)
  expect(reply.note).toContain('could not be read')
  const rows = reply.recent!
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
  const q = { ...await savedTarget(), op: 'session.resume' as const }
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

vi.mock('@/tauri/files', async importOriginal => ({
  ...await importOriginal<typeof import('@/tauri/files')>(),
  checkDetectedMedia: vi.fn(), registerOpenedMedia: vi.fn(async (path: string) => path),
  readRemoteMediaChunk: vi.fn(),
  readRemoteImage: vi.fn(),
}))
const shrink = vi.hoisted(() => vi.fn())
vi.mock('./thumbnail', () => ({ thumbnail: shrink }))

const shot = {
  path: 'C:/private/frame.png', kind: 'image' as const, source: 'secret',
  shownAt: 123, terminalId: 'secret', opened: true, version: '42:196609',
}
const firstChunk = {
  mime: 'image/png', size: 196609, version: shot.version + ':' + 'a'.repeat(64),
  data: 'A'.repeat(262144),
}
async function mediaRequest() {
  useMediaStore.setState({ items: [shot] })
  const { generation, media } = await currentPane()
  return {
    id: 'preview', op: 'media.read' as const, workspaceId: 'one', paneId: 'pane',
    generation, mediaId: media![0].id, offset: 0,
  }
}
afterEach(() => {
  useMediaStore.setState({ items: [] })
  vi.mocked(readRemoteMediaChunk).mockReset()
})

test('media lists only opened, bounded pane items and never exposes gallery paths or source', async () => {
  useMediaStore.setState({ items: [
    { ...shot, terminalId: '' },
    { ...shot, label: 'marked' },
    { ...shot, path: 'C:/swarmterm-clipboard/10/a.png' },
    { ...shot, path: 'C:/swarmterm-marked/20/a.png' },
    { ...shot, path: 'C:/swarmterm-phone-ABC123/attachment.png' },
    { ...shot, path: 'C:/private/a.svg' },
    { ...shot, version: '42:16777217' },
    ...Array.from({ length: 14 }, (_, i) => ({ ...shot, path: 'C:/private/frame' + i + '.png' })),
  ] })
  const { media } = await currentPane()
  expect(media).toHaveLength(12)
  expect(media![0]).toEqual({ name: 'frame0.png', shownAt: 123, kind: 'image', bytes: 196609, small: true, id: expect.any(String) })
  expect(JSON.stringify(media)).not.toMatch(/secret|private|run1/)
})

test('media registration cannot transfer an older detection into a new session', async () => {
  mock.session = 'old'
  useMediaStore.setState({ items: [{ ...shot, opened: false }] })
  expect((await currentPane()).media).toBeUndefined()
  mock.session = 'new'
  useMediaStore.setState({ items: [shot] })
  expect((await currentPane()).media).toBeUndefined()
  useMediaStore.setState({ items: [{ ...shot, version: '43:50' }] })
  expect((await currentPane()).media?.[0].bytes).toBe(50)
})

test('media pins the first read to the gallery stamp and continuations to its full version', async () => {
  const q = await mediaRequest()
  const next = { ...q, offset: MEDIA_CHUNK_BYTES, version: firstChunk.version }
  await expect(execute(next, () => true)).rejects.toThrow()
  const read = vi.mocked(readRemoteMediaChunk)
  read.mockResolvedValueOnce(firstChunk).mockResolvedValueOnce({ ...firstChunk, data: 'AA==' })
  expect((await execute(q, () => true)).chunk).toEqual(firstChunk)
  expect((await execute(next, () => true)).chunk?.data).toBe('AA==')
  expect(read.mock.calls).toEqual([
    [shot.path, 0, shot.version, undefined], [shot.path, MEDIA_CHUNK_BYTES, next.version, undefined],
  ])
})

test('media serves smaller chunks only at their own boundaries', async () => {
  const q = { ...await mediaRequest(), length: MEDIA_SMALL_CHUNK_BYTES }
  const read = vi.mocked(readRemoteMediaChunk)
  read.mockResolvedValue({ ...firstChunk, data: 'A'.repeat(Math.ceil(MEDIA_SMALL_CHUNK_BYTES / 3) * 4) })
  await execute(q, () => true)
  const next = { ...q, offset: MEDIA_SMALL_CHUNK_BYTES, version: firstChunk.version }
  await execute(next, () => true)
  expect(read).toHaveBeenLastCalledWith(shot.path, MEDIA_SMALL_CHUNK_BYTES, firstChunk.version, MEDIA_SMALL_CHUNK_BYTES)
  // Without a length an older phone still reads whole large chunks.
  for (const patch of [{ length: undefined }, { length: 1 }, { length: '65536' as never }, { offset: 1 }])
    await expect(execute({ ...next, ...patch }, () => true)).rejects.toThrow()
  read.mockResolvedValue({ ...firstChunk, data: firstChunk.data })
  await expect(execute(q, () => true)).rejects.toThrow()
  await expect(execute({ ...list, length: MEDIA_SMALL_CHUNK_BYTES }, () => true)).rejects.toThrow()
})

test('media sends one small preview per file version and never the original', async () => {
  const { offset: _, ...rest } = await mediaRequest()
  const q = { ...rest, op: 'media.thumb' as const }
  const read = vi.mocked(readRemoteImage)
  read.mockResolvedValue(new ArrayBuffer(8))
  shrink.mockReset().mockResolvedValue('AAAA')
  const thumb = { mime: 'image/webp', data: 'AAAA' }
  expect(await execute(q, () => true)).toEqual({ id: q.id, thumb })
  expect(await execute(q, () => true)).toEqual({ id: q.id, thumb })
  expect(read.mock.calls).toEqual([[shot.path, shot.version]])
  expect(readRemoteMediaChunk).not.toHaveBeenCalled()
  for (const patch of [{ offset: 0 }, { path: shot.path }, { mediaId: 'other' }, { generation: 'other' }, { paneId: 'x' }])
    await expect(execute({ ...q, ...patch }, () => true)).rejects.toThrow()
  // A new version of the file needs a new preview. Failures are not kept.
  useMediaStore.setState({ items: [{ ...shot, version: '43:50' }] })
  const next = { ...q, mediaId: (await currentPane()).media![0].id }
  shrink.mockResolvedValueOnce(undefined)
  await expect(execute(next, () => true)).rejects.toThrow('Preview unavailable')
  shrink.mockImplementationOnce(async () => { clearPeerCatalogs(); return 'BBBB' })
  await expect(execute(next, () => true)).rejects.toThrow()
  useMediaStore.setState({ items: [{ ...shot, path: 'C:/private/a.mp4', kind: 'video' }] })
  const video = { ...q, mediaId: (await currentPane()).media![0].id }
  await expect(execute(video, () => true)).rejects.toThrow()
  expect(read).toHaveBeenCalledTimes(3)
})

test('media excludes unstamped clicks and rejects a replacement before the first read', async () => {
  useMediaStore.setState({ items: [{ ...shot, version: undefined }] })
  expect((await currentPane()).media).toBeUndefined()
  const q = await mediaRequest()
  vi.mocked(readRemoteMediaChunk).mockResolvedValueOnce({ ...firstChunk, version: '43:196609:' + 'b'.repeat(64) })
  await expect(execute(q, () => true)).rejects.toThrow(/unavailable/i)
  expect(readRemoteMediaChunk).toHaveBeenCalledWith(shot.path, 0, shot.version, undefined)
})

test('media rotates peer handles but preserves file identity across reconnects', async () => {
  const q = await mediaRequest()
  const read = vi.mocked(readRemoteMediaChunk)
  read.mockResolvedValueOnce(firstChunk)
  await execute(q, () => true)
  clearPeerCatalogs()
  const mediaId = (await currentPane()).media![0].id
  expect(mediaId).not.toBe(q.mediaId)
  await expect(execute({
    ...q, mediaId, offset: MEDIA_CHUNK_BYTES, version: firstChunk.version,
  }, () => true)).rejects.toThrow(/unavailable/i)
  expect(read).toHaveBeenCalledOnce()
  read.mockResolvedValueOnce({ ...firstChunk, version: shot.version + ':' + 'b'.repeat(64) })
  await expect(execute({ ...q, mediaId }, () => true)).rejects.toThrow(/unavailable/i)
  expect(read).toHaveBeenLastCalledWith(shot.path, 0, firstChunk.version, undefined)
})

test('media rejects path injection, malformed offsets, wrong targets and expired handles before IPC', async () => {
  const q = await mediaRequest()
  for (const patch of [
    { path: shot.path }, { text: 'file' }, { mediaId: shot.path }, { offset: 1 }, { offset: -1 },
    { offset: MEDIA_CHUNK_BYTES }, { version: firstChunk.version }, { generation: 'other' },
    { workspaceId: 'another' }, { paneId: 'another' },
  ]) await expect(execute({ ...q, ...patch }, () => true)).rejects.toThrow()
  clearPeerCatalogs()
  const fresh = (await currentPane()).media![0].id
  expect(fresh).not.toBe(q.mediaId)
  await expect(execute(q, () => true)).rejects.toThrow()
  mock.generation = 'run2'
  await expect(execute({ ...q, mediaId: fresh }, () => true)).rejects.toThrow()
  expect((await currentPane()).media).toBeUndefined()
  expect(readRemoteMediaChunk).not.toHaveBeenCalled()
})

test('media cannot be replayed against a second live pane with its own valid generation', async () => {
  mock.mixed = true
  useMediaStore.setState({ items: [{ ...shot, terminalId: 'alpha' }] })
  const data = await execute({ id: 'list', op: 'workspace.list' }, () => true)
  const [a, b] = data.workspaces![0].panes
  expect(b.media).toBeUndefined()
  await expect(execute({
    id: 'read', op: 'media.read', workspaceId: 'one', paneId: b.id,
    generation: b.generation, mediaId: a.media![0].id, offset: 0,
  }, () => true)).rejects.toThrow()
  expect(readRemoteMediaChunk).not.toHaveBeenCalled()
})

test.each(['revoked', 'evicted', 'overwritten', 'inactive', 'session', 'dead'])(
  'media discards in-flight bytes when %s', async reason => {
    mock.session = 'old'
    const q = await mediaRequest()
    let active = true
    vi.mocked(readRemoteMediaChunk).mockImplementationOnce(async () => {
      if (reason === 'revoked') clearPeerCatalogs()
      if (reason === 'evicted') useMediaStore.setState({ items: [] })
      if (reason === 'overwritten') useMediaStore.setState({ items: [{ ...shot, version: '43:15' }] })
      if (reason === 'inactive') active = false
      if (reason === 'session') mock.session = 'different'
      if (reason === 'dead') mock.alive = false
      return firstChunk
    })
    await expect(execute(q, () => active)).rejects.toThrow(/unavailable/i)
    expect(readRemoteMediaChunk).toHaveBeenCalledOnce()
  },
)

async function accountRequest() {
  const data = await execute({ id: 'list', op: 'workspace.list' }, () => true)
  const p = data.workspaces![0].panes[0]
  const choices = data.launch!.find(row => row.agent === p.agent)!.accounts
  expect(p.account?.current).toBe(choices[1].id)
  return { id: 'pick', op: 'account.switch' as const, workspaceId: 'one', paneId: p.id,
    generation: p.generation, action: p.action, agent: p.agent, account: choices[0].id,
    accountRevision: p.account!.revision }
}

test('tells the phone why a pane cannot switch, never the error itself', async () => {
  mock.account = 'private-id'
  const { showError, dismissError } = usePendingSwitchStore.getState()
  try {
    mock.preview = { spawn: 'spawn', id: 'conversation' }
    expect((await currentPane()).account).toMatchObject({ canSwitch: false, problem: 'unverified' })
    mock.preview = undefined
    mock.session = 'conversation'
    showError('secret', 'Error: Cannot verify the conversation and working folder')
    expect((await currentPane()).account).toMatchObject({ canSwitch: true, failed: true, problem: 'conversation' })
    showError('secret', 'C:/private/path exploded')
    const { account } = await currentPane()
    expect(account).toMatchObject({ failed: true })
    expect(account!.problem).toBeUndefined()
    expect(JSON.stringify(account)).not.toContain('private/path')
  } finally {
    dismissError('secret')
    mock.preview = undefined
    mock.session = ''
  }
})

test('pane accounts publish only live matching handles and filtered usage', async () => {
  mock.account = 'private-id'
  const at = Date.now() - 600000
  const resetsAt = Math.floor(Date.now() / 1000) + 3600
  useAccountUsageStore.setState({ byAccount: {
    'codex:private-id': { at, fiveHour: { pct: 0, resetsAt, ...{ secret: 'private' } }, sevenDay: { pct: 101 } },
    'codex:': { at, fiveHour: { pct: 99, resetsAt: 1 }, sevenDay: { pct: NaN } },
  } })
  const data = await execute({ id: 'list', op: 'workspace.list' }, () => true)
  expect(data.launch![0].accounts.map(a => a.usage)).toEqual([undefined, { at, fiveHour: { pct: 0, resetsAt } }])
  expect(JSON.stringify(data)).not.toMatch(/private|secret/)
  await accountRequest()
  mock.alive = false
  expect((await currentPane()).account).toBeUndefined()
  mock.alive = true
  mock.account = 'missing'
  expect((await currentPane()).account).toBeUndefined()
  mock.agent = 'shell'
  expect((await currentPane()).account).toBeUndefined()
  useAccountUsageStore.setState({ byAccount: {} })
})

test('pane accounts keep weekly-only and combined usage separate through independent resets', async () => {
  const at = Date.now() - 60000
  const now = Math.floor(Date.now() / 1000)
  const fiveHour = { pct: 13, resetsAt: now + 9000 }
  const sevenDay = { pct: 87, resetsAt: now + 500000 }
  const expired = { pct: 12, resetsAt: now - 1 }
  const weekly = { at, sevenDay }
  const both = { at, fiveHour, sevenDay }
  async function usage() {
    const data = await execute({ id: 'list', op: 'workspace.list' }, connected)
    return data.launch![0].accounts.map(row => row.usage)
  }
  try {
    useAccountUsageStore.setState({ byAccount: { 'codex:': weekly, 'codex:private-id': both } })
    expect(await usage()).toEqual([weekly, both])
    useAccountUsageStore.setState({ byAccount: { 'codex:': both, 'codex:private-id': weekly } })
    expect(await usage()).toEqual([both, weekly])
    useAccountUsageStore.setState({ byAccount: {
      'codex:': { ...both, fiveHour: expired }, 'codex:private-id': { ...both, sevenDay: expired },
    } })
    expect(await usage()).toEqual([weekly, { at, fiveHour }])
  } finally {
    useAccountUsageStore.setState({ byAccount: {} })
  }
})

test('pane accounts reject stale consent, changed profiles, owner loss and task replacement', async () => {
  mock.account = 'private-id'
  mock.session = 'conversation'
  mock.state = 'working'
  const q = await accountRequest()
  mock.since++
  await expect(execute(q, () => true)).rejects.toThrow()
  const next = await accountRequest()
  mock.session = 'new'
  await expect(execute(next, () => true)).rejects.toThrow()
  const last = await accountRequest()
  let owner = true
  mock.inspect.mockImplementationOnce(async () => {
    owner = false
    return { rootAvailable: true, panes: [{ directoryAvailable: true, accountAvailable: true }] }
  })
  await expect(execute(last, () => owner)).rejects.toThrow()
  clearPeerCatalogs()
  await expect(execute(last, () => true)).rejects.toThrow()
  const fresh = await accountRequest()
  mock.aliveCheck.mockImplementationOnce(async () => { mock.bound = 'other'; return true })
  await expect(execute(fresh, () => true)).rejects.toThrow()
  mock.bound = 'private-id'
  expect(mock.switch).not.toHaveBeenCalled()
})

test('pane accounts withdraw consent when the blocked choice changes during inspection', async () => {
  mock.account = 'private-id'
  mock.session = 'conversation'
  mock.question = 'Approve edit?'
  const q = await accountRequest()
  const pane = await currentPane()
  expect(pane.input).toBe('wait')
  expect(pane.question).toBe(mock.question)
  mock.aliveCheck.mockImplementationOnce(async () => { mock.question = 'Approve deletion?'; return true })
  await expect(execute(q, connected)).rejects.toThrow()
  const updated = await currentPane()
  expect(updated.account?.revision).toBe(q.accountRevision)
  expect(updated.action).not.toBe(q.action)
  expect(mock.switch).not.toHaveBeenCalled()
  expect(mock.write).not.toHaveBeenCalled()
})

test('pane accounts queue busy manual switches and cancel only the exact pending request', async () => {
  mock.account = 'private-id'
  mock.session = 'conversation'
  mock.state = 'working'
  const q = await accountRequest()
  await execute(q, () => true)
  expect(mock.switch).toHaveBeenCalledWith('secret', undefined, {
    authorized: expect.any(Function), profiles: { from: 'private-dir', to: null },
  })
  const pending = { terminalId: 'secret', leafId: 'pane', agentId: 'codex' as const, generation: 1,
    from: mock.account, to: undefined, sessionId: mock.session, source: 'user' as const, queuedAt: Date.now() }
  const store = usePendingSwitchStore.getState()
  store.queue(pending, 'agent-working')
  expect((await currentPane()).account?.pending).toMatchObject({ target: q.account, hold: 'agent-working' })
  const cancel = { ...await accountRequest(), op: 'account.cancel' as const }
  store.queue({ ...pending }, 'agent-working')
  await expect(execute(cancel, () => true)).rejects.toThrow()
  expect(mock.cancel).not.toHaveBeenCalled()
  await execute({ ...await accountRequest(), op: 'account.cancel' }, () => true)
  expect(mock.cancel).toHaveBeenCalledWith('secret')
  store.drop('secret')
})

function queuedPick() {
  mock.account = 'private-id'
  mock.session = 'conversation'
  return { terminalId: 'secret', leafId: 'pane', agentId: 'codex', generation: 1,
    from: mock.account, to: undefined, sessionId: mock.session, source: 'user' as const, queuedAt: Date.now() }
}

test('fixed picks survive a transient disconnect but not stale wire requests or expired authorization', async () => {
  const pending = queuedPick()
  mock.state = 'working'
  const q = await accountRequest()
  let live = true
  await execute(q, () => live, undefined, undefined, () => true)
  const remote = mock.switch.mock.calls[0][2]
  const store = usePendingSwitchStore.getState()
  const pick = { ...pending, remote }
  store.queue(pick, 'agent-working')
  const deps: SwitchDeps = {
    now: Date.now,
    pane: () => ({ ...pending, accountId: pending.from }),
    current: p => usePendingSwitchStore.getState().byId.secret === p,
    snapshot: () => ({
      agentState: mock.state === 'working' ? 'working' : 'idle', agentSinceMs: 0, liveComposer: true,
      mounted: true, focused: false, lastKeyAt: undefined, draft: false, dirty: false, subagents: 0,
    }),
    transfer: vi.fn(async () => true),
    apply: vi.fn(),
  }
  try {
    live = false
    clearPeerCatalogs({ keepSavedChats: true })
    expect(await runSwitch(pick, deps)).toEqual({ kind: 'held', hold: 'agent-working' })
    expect(deps.transfer).not.toHaveBeenCalled()
    const pane = await currentPane()
    expect(pane.account?.pending?.target).toBeTruthy()
    expect(pane.account?.pending?.target).not.toBe(q.account)
    await expect(execute(q, connected)).rejects.toThrow()
    expect(mock.switch).toHaveBeenCalledTimes(1)
    expect(remote.authorized()).toBe(true)
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 295_000)
    mock.state = 'idle'
    expect(await runSwitch(pick, deps)).toEqual({ kind: 'switched' })
    expect(deps.apply).toHaveBeenCalledTimes(1)
    clock.mockReturnValue(now + 300_000)
    expect(await runSwitch(pick, deps)).toEqual({ kind: 'dropped', reason: 'remote-authorization-lost' })
    expect(deps.transfer).toHaveBeenCalledTimes(1)
    store.drop('secret')
    expect(await runSwitch(pick, deps)).toEqual({ kind: 'stale' })
  } finally {
    vi.restoreAllMocks()
    store.drop('secret')
  }
})

test('a fixed pick can wait for long jobs while the original phone stays connected', async () => {
  queuedPick()
  let live = true
  await execute(await accountRequest(), () => live, undefined, undefined, connected)
  const { authorized } = mock.switch.mock.calls[0][2]
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000)
  try {
    expect(authorized()).toBe(true)
    live = false
    clearPeerCatalogs({ keepSavedChats: true })
    expect(authorized()).toBe(false)
  } finally { clock.mockRestore() }
})

test.each(['pairing', 'profile', 'source login', 'target login', 'process', 'session', 'reset'])(
  'fixed picks lose authorization after a change of %s', async change => {
    queuedPick()
    let paired = true
    await execute(await accountRequest(), connected, undefined, undefined, () => paired)
    const { authorized } = mock.switch.mock.calls[0][2]
    expect(authorized()).toBe(true)
    const { accounts, statuses } = useAgentAccountsStore.getState()
    if (change === 'pairing') paired = false
    if (change === 'profile') {
      useAgentAccountsStore.setState({ accounts: [] })
      useAgentAccountsStore.setState({ accounts })
    }
    if (change.endsWith('login')) {
      const key = change === 'source login' ? 'codex:private-id' : 'codex:'
      useAgentAccountsStore.setState({ statuses: { ...statuses, [key]: { state: 'connected', identity: 'other' } } })
      useAgentAccountsStore.setState({ statuses })
    }
    if (change === 'process') mock.generation = 'run2'
    if (change === 'session') {
      mock.session = 'other'
      await currentPane()
    }
    if (change === 'reset') clearPeerCatalogs()
    expect(authorized()).toBe(false)
  })

test('fixed picks reject an unverifiable login', async () => {
  queuedPick()
  useAgentAccountsStore.setState({ refreshStatus: async () => undefined })
  await expect(execute(await accountRequest(), connected)).rejects.toThrow()
  expect(mock.switch).not.toHaveBeenCalled()
})

test('pane accounts publish recovery even after the queue has cleared', async () => {
  queuedPick()
  const { setRecovery } = usePendingSwitchStore.getState()
  try {
    setRecovery('secret', 'copying')
    expect((await currentPane()).account?.recovery).toBe('copying')
    setRecovery('secret', 'attention')
    expect((await currentPane()).account?.recovery).toBe('attention')
  } finally { setRecovery('secret') }
})

test('Claude timed retry with a custom model status accepts a message without cancelling the timer', async () => {
  mock.agent = 'claude-code'
  const draw = (text = '') => {
    const rule = '─'.repeat(44)
    show(["You've hit your 5-hour limit", rule, '❯\u00a0' + text, rule,
      '  ⚠ Usage limit reached · limit resets', '  2:30pm',
      '    Continuing automatically at 2:30pm ·', '    esc to cancel · /usage-credits to',
      '    continue now', '  5h ████████ 100% 3h 40m left', '  7d ████████ 99% 5d 1h left',
      '  Opus 5.6 low ██░░░░░░ 240.8k/1.0M ($4.24)'], 2)
    mock.view!.cols = 44
  }
  draw()
  const pane = await currentPane()
  expect(pane.menu).toBeUndefined()
  mock.write.mockImplementationOnce(() => draw('Continue after reset'))
  const send = { ...request, generation: pane.generation, text: 'Continue after reset' }
  expect(await execute(send, connected)).toMatchObject({ note: 'Sent to pane' })
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~Continue after reset\x1b[201~', '\r'])
})

test('Claude timed retry keeps a scrolled draft and permits only a confirmed account change', async () => {
  const pending = { ...queuedPick(), agentId: 'claude-code' }
  mock.agent = pending.agentId
  useAgentAccountsStore.setState({
    accounts: [{ id: 'private-id', name: 'Work', agentId: 'claude-code', configDir: 'private-dir' }],
  })
  const store = usePendingSwitchStore.getState()
  const rows = [
    'Agent stopped due to HTTP 429',
    '─── ↑ 9 more  Earlier work… ─',
    '  page and other versions drop down. And', '  then when I played it, played it from',
    '  the wrong tracker.', '────────────────────────────',
    '  ⚠ Usage limit reached · limit resets 1am',
    '    Continuing automatically at 1am · esc',
    '    to cancel · /usage-credits to continue', '    now',
    '  5h ████████ 100% 2h 42m left', '  7d ███████░ 91% 5d 5h left',
  ]
  show(rows, 4)
  store.queue(pending, 'draft')
  try {
    const pane = await currentPane()
    expect(pane.menu).toBeUndefined()
    expect(pane.account?.pending).toMatchObject({ hold: 'draft', canForce: true })
    const q = { ...await accountRequest(), op: 'account.force' as const }
    await expect(execute(q, connected)).rejects.toThrow()
    await execute({ ...q, confirmed: true }, connected)
    const { authorized } = mock.confirmSwitch.mock.calls[0][1]
    expect(authorized()).toBe(true)
    show([...rows, 'Enter to confirm · Esc to cancel'], 4)
    expect(authorized()).toBe(false)
    expect((await currentPane()).account?.pending?.canForce).toBeUndefined()
    expect(mock.write).not.toHaveBeenCalled()
  } finally { store.drop('secret') }
})

test.each(['subagents', 'draft'] as const)('pane accounts confirm exactly one manual %s hold', async hold => {
  const pending = queuedPick()
  mock.draft = hold === 'draft'
  const store = usePendingSwitchStore.getState()
  store.queue(pending, hold)
  try {
    expect((await currentPane()).account?.pending?.canForce).toBe(true)
    const q = { ...await accountRequest(), op: 'account.force' as const }
    await expect(execute(q, connected)).rejects.toThrow()
    await expect(execute({ ...q, confirmed: true, account: 'wrong' }, connected)).rejects.toThrow()
    expect(mock.confirmSwitch).not.toHaveBeenCalled()
    await execute({ ...q, confirmed: true }, connected)
    expect(mock.confirmSwitch).toHaveBeenCalledWith(pending, {
      allowHold: hold, authorized: expect.any(Function), profiles: { from: 'private-dir', to: null },
    })
    const { authorized } = mock.confirmSwitch.mock.calls[0][1]
    expect(authorized()).toBe(true)
    typing.getState().noteInput('secret', 'a')
    expect(authorized()).toBe(false)
    expect((await currentPane()).account?.pending?.canForce).toBeUndefined()
    expect(mock.switch).not.toHaveBeenCalled()
  } finally { store.drop('secret') }
})

test.each(['pool', 'user'] as const)('pane accounts confirm only the displayed Claude %s jobs, on this pane and this connection', async source => {
  mock.agent = 'claude-code'
  const pending = { ...queuedPick(), agentId: mock.agent, source, poolId: source === 'pool' ? 'private-pool' : undefined,
    spawnId: mock.generation, backgroundRevision: 'opaque-revision' }
  const { layout } = snapshot()
  if (layout.type !== 'leaf') throw Error()
  layout.poolId = pending.poolId
  useAgentAccountsStore.setState({
    accounts: [{ id: mock.account!, name: 'Work', agentId: 'claude-code', configDir: 'private' }],
  })
  const store = usePendingSwitchStore.getState()
  try {
    for (const patch of [{ poolId: 'different' }, { spawnId: 'different' }, { backgroundRevision: '' }]) {
      store.queue({ ...pending, ...patch }, 'background')
      expect((await currentPane()).account?.pending?.canForce).toBeUndefined()
    }
    store.queue(pending, 'background')
    const pane = await currentPane()
    expect(pane.account?.pending).toMatchObject({ hold: 'background', canForce: true })
    expect(JSON.stringify(pane)).not.toContain('opaque-revision')
    const stale = { ...await accountRequest(), op: 'account.force' as const }
    await expect(execute(stale, connected)).rejects.toThrow()
    const changed = { ...pending, backgroundRevision: 'replacement' }
    store.queue(changed, 'background')
    await expect(execute({ ...stale, confirmed: true }, connected)).rejects.toThrow()
    let active = true
    await execute({ ...await accountRequest(), op: 'account.force', confirmed: true }, () => active, undefined, undefined, connected)
    expect(mock.confirmSwitch).toHaveBeenCalledWith(changed, expect.objectContaining({ allowHold: 'background' }))
    const { authorized } = mock.confirmSwitch.mock.calls[0][1]
    expect(authorized()).toBe(true)
    active = false
    expect(authorized()).toBe(false)
    expect(mock.pool).not.toHaveBeenCalled()
  } finally { store.drop('secret') }
})

test.each(['working', 'blocked'])('pane accounts require a live retry for a %s Claude background override', async state => {
  mock.agent = 'claude-code'
  mock.state = state
  const pending = { ...queuedPick(), agentId: mock.agent, spawnId: mock.generation, backgroundRevision: 'opaque' }
  useAgentAccountsStore.setState({
    accounts: [{ id: mock.account!, name: 'Work', agentId: 'claude-code', configDir: 'private' }],
  })
  const store = usePendingSwitchStore.getState()
  store.queue(pending, 'background')
  try {
    expect((await currentPane()).account?.pending?.canForce).toBeUndefined()
    const rule = '─'.repeat(70)
    const rows = [rule, '❯ ', rule, '⚠ Usage limit reached · limit resets 9:50pm',
      'Continuing automatically at 9:50pm · esc to cancel',
      '⏵⏵ auto mode on · 4 background tasks · ← 5 agents · ↓ to manage']
    show(rows, 1)
    expect((await currentPane()).account?.pending?.canForce).toBe(true)
    await execute({ ...await accountRequest(), op: 'account.force', confirmed: true }, connected)
    const { authorized } = mock.confirmSwitch.mock.calls[0][1]
    expect(authorized()).toBe(true)
    show([...rows, 'Enter to confirm · Esc to cancel'], 1)
    expect(authorized()).toBe(false)
    expect((await currentPane()).account?.pending?.canForce).toBeUndefined()
  } finally { store.drop('secret') }
})

test('pane accounts never force pool subagent or another hold and invalidate replaced consent', async () => {
  const pending = queuedPick()
  const store = usePendingSwitchStore.getState()
  try {
    for (const hold of ['agent-working', 'agent-blocked', 'settling', 'typing', 'hidden', null] as const) {
      store.queue(pending, hold)
      expect((await currentPane()).account?.pending?.canForce).toBeUndefined()
      await expect(execute({ ...await accountRequest(), op: 'account.force', confirmed: true }, connected)).rejects.toThrow()
    }
    store.queue({ ...pending, source: 'pool' }, 'subagents')
    await expect(execute({ ...await accountRequest(), op: 'account.force', confirmed: true }, connected)).rejects.toThrow()
    store.queue(pending, 'subagents')
    const stale = { ...await accountRequest(), op: 'account.force' as const, confirmed: true as const }
    mock.aliveCheck.mockImplementationOnce(async () => { store.queue({ ...pending }, 'subagents'); return true })
    await expect(execute(stale, connected)).rejects.toThrow()
    const typed = { ...await accountRequest(), op: 'account.force' as const, confirmed: true as const }
    typing.getState().clearTyping('secret')
    await expect(execute(typed, connected)).rejects.toThrow()
    mock.state = 'working'
    expect((await currentPane()).account?.pending?.canForce).toBeUndefined()
    mock.state = 'idle'
    mock.composing = true
    expect((await currentPane()).account?.pending?.canForce).toBeUndefined()
    expect(mock.confirmSwitch).not.toHaveBeenCalled()
  } finally { store.drop('secret') }
})

test('pane accounts never force an unreadable draft or a question on an idle screen', async () => {
  const pending = queuedPick()
  const store = usePendingSwitchStore.getState()
  store.queue(pending, 'draft')
  try {
    expect((await currentPane()).account?.pending?.canForce).toBeUndefined()
    mock.draft = true
    const force = { ...await accountRequest(), op: 'account.force' as const, confirmed: true as const }
    mock.held = { kind: 'request', view: 'Trust this directory?' }
    await expect(execute(force, connected)).rejects.toThrow()
    mock.held = undefined
    mock.requestedAt = Date.now()
    mock.requested = true
    expect((await currentPane()).account?.pending?.canForce).toBeUndefined()
    mock.requested = false
    mock.requestedAt = undefined
    await execute({ ...await accountRequest(), op: 'account.force', confirmed: true }, connected)
    const { authorized } = mock.confirmSwitch.mock.calls[0][1]
    expect(authorized()).toBe(true)
    mock.draft = false
    expect(authorized()).toBe(false)
  } finally { store.drop('secret') }
})

test('pane accounts invalidate subagent consent when more work starts during the copy', async () => {
  const pending = queuedPick()
  const store = usePendingSwitchStore.getState()
  store.queue(pending, 'subagents')
  try {
    await execute({ ...await accountRequest(), op: 'account.force', confirmed: true }, connected)
    const { authorized } = mock.confirmSwitch.mock.calls[0][1]
    expect(authorized()).toBe(true)
    useSubagentStore.getState().note('secret', { generation: 1, edge: 'start' }, Date.now())
    expect(authorized()).toBe(false)
  } finally { store.drop('secret') }
})

test('pane accounts leave a Claude pool only on a verified fixed pick and bind the queue to this catalog', async () => {
  mock.agent = 'claude-code'
  mock.account = 'private-id'
  mock.session = 'conversation'
  const { layout } = snapshot()
  if (layout.type !== 'leaf') throw Error()
  layout.poolId = 'private-pool'
  useAgentAccountsStore.setState({
    accounts: [{ id: mock.account, name: 'Work', agentId: 'claude-code', configDir: 'private' }],
  })
  const q = await accountRequest()
  const pane = await currentPane()
  expect(pane.account?.pooled).toBe(true)
  for (const extra of [{ account: 'workspace' }, { account: pane.account?.current }, { agent: 'codex' },
    { accountRevision: undefined }, { force: true }, { workspaceId: 'other' }])
    await expect(execute({ ...q, ...extra }, connected)).rejects.toThrow()
  expect(mock.pool).not.toHaveBeenCalled()
  await execute(q, connected)
  expect(mock.pool).toHaveBeenCalledWith('pane', undefined)
  expect(mock.pool.mock.invocationCallOrder[0]).toBeLessThan(mock.switch.mock.invocationCallOrder[0])
  const { authorized } = mock.switch.mock.calls[0][2]
  expect(authorized()).toBe(true)
  useAgentAccountsStore.setState({ accounts: [] })
  expect(authorized()).toBe(false)
})

test('a working Codex pane publishes usage without the picker and rejects a late read after switching', async () => {
  mock.state = 'working'
  mock.account = mock.bound = 'private-id'
  const { id, layout } = snapshot()
  if (layout.type !== 'leaf') throw Error()
  layout.sessionId = 'private-session'
  const sample = { at: Date.now() - 1000, sevenDay: { pct: 78 } }
  mock.usage.mockResolvedValueOnce(['version', sample, 'fixture-login'])
  const q = { id: 'list', op: 'workspace.list' as const }
  const clock = vi.spyOn(performance, 'now').mockReturnValue(10000)
  try {
    await execute(q, connected)
    expect(mock.usage).toHaveBeenCalledWith('private-session', 'private-id', undefined)
    const data = await execute(q, connected)
    expect(data.launch![0].accounts[1].usage).toEqual(sample)
    expect(JSON.stringify(data)).not.toMatch(/version|private-session|fixture-login/)
    expect(mock.usage).toHaveBeenCalledTimes(1)
    mock.state = 'idle'
    const watched = { ...q, workspaceId: id, paneId: layout.id }
    clock.mockReturnValue(11000)
    mock.usage.mockResolvedValueOnce(['copy', { ...sample, at: Date.now() - 120000 }, 'fixture-login'])
    useAccountUsageStore.setState({ byAccount: {} })
    await execute(q, connected, undefined, watched)
    expect(useAccountUsageStore.getState().byAccount['codex:private-id']).toBeUndefined()
    clock.mockReturnValue(12000)
    mock.usage.mockResolvedValueOnce(['version', sample, 'fixture-login'])
    await execute(q, connected, undefined, watched)
    clock.mockReturnValue(13000)
    mock.usage.mockResolvedValueOnce(['changed', { ...sample, at: Date.now() - 10 }, 'other-login'])
    const statuses = useAgentAccountsStore.getState().statuses
    useAgentAccountsStore.setState({ statuses: { 'codex:private-id': { state: 'connected', identity: 'fixture-login' } } })
    await execute(q, connected, undefined, watched)
    useAgentAccountsStore.setState({ statuses })
    expect(useAccountUsageStore.getState().byAccount['codex:private-id']?.at).toBe(sample.at)
    clock.mockReturnValue(14000)
    let resolve!: (value: unknown) => void
    const pending = new Promise<unknown>(done => { resolve = done })
    mock.usage.mockReturnValueOnce(pending)
    await execute(q, connected, undefined, watched)
    expect(mock.usage).toHaveBeenLastCalledWith('private-session', 'private-id', 'version')
    mock.bound = 'other'
    resolve(['later', { at: Date.now(), sevenDay: { pct: 99 } }, 'fixture-login'])
    await pending
    expect(useAccountUsageStore.getState().byAccount['codex:private-id']).toEqual({ ...sample, source: 'codex', identity: 'fixture-login' })
  } finally {
    clock.mockRestore()
    mock.bound = 'private-id'
    mock.usage.mockReset()
    useAccountUsageStore.setState({ byAccount: {} })
  }
})
test('pane accounts refresh local Codex samples only on explicit request and stop on owner loss', async () => {
  const refreshStatus = vi.fn(async () => undefined)
  const original = useAgentAccountsStore.getState().refreshStatus
  useAgentAccountsStore.setState({ refreshStatus })
  try {
    let owner = true
    refreshStatus.mockImplementationOnce(async () => { owner = false; return undefined })
    await currentPane()
    expect(refreshStatus).not.toHaveBeenCalled()
    const q = { id: 'refresh', op: 'account.refresh' as const }
    await execute(q, () => owner)
    await execute(q, connected)
    expect(refreshStatus.mock.calls).toEqual([['codex', undefined, false]])
  } finally {
    useAgentAccountsStore.setState({ refreshStatus: original })
  }
})
test('slash Codex explains an unfamiliar prompt without submitting the command', async () => {
  mock.agent = 'codex'
  const rule = '─'.repeat(44)
  show([rule, '› ', rule, 'Unrecognized status text'], 1)
  mock.view!.cols = 44
  const { generation, slash } = await currentPane()
  await expect(execute({ ...request, generation, slash, agent: 'codex', op: 'slash.send', text: '/model' }, connected)).rejects.toThrow(/could not verify the Codex prompt/)
  expect(mock.write).not.toHaveBeenCalled()
})
test.each([
  { working: false, footer: ['  GPT-6.3-Astra medium · claude · dev'] },
  ...[false, true].map(working => ({ working, footer: [
    '  GPT-6.3-Astra low · weekly 22% left ·',
    '  3.92M used · 584M in · 653K out ·',
    '  ~$1,234.56 [default]', working ? '  ← 2 agents · esc to interrupt' : '  ← for agents    ⚠ 2 warnings · f2 to view',
  ] })),
])('slash Codex reads /model in a narrow pane with status $footer (working=$working)', async ({ working, footer }) => {
  if (working) mock.state = 'working'
  mock.agent = 'codex'
  const rule = '─'.repeat(44)
  const prompt = (draft = '') => {
    show([rule, '› ' + draft, rule, ...footer], 1)
    mock.view!.cols = 44
  }
  prompt()
  const { generation, action, slash } = await currentPane()
  mock.write.mockImplementationOnce(() => prompt('/model')).mockImplementationOnce(() => {
    show(['Select Model and Effort', '› 1. GPT-6.3-Astra', '  2. GPT-6.2-Sol', 'enter select · esc back'], 3)
    mock.view!.cols = 44
  })
  await execute({ ...request, generation, action, slash, agent: 'codex', op: 'slash.send', text: '/model' }, connected)
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~/model \x1b[201~', '\r'])
  expect((await currentPane()).menu?.id).toBeTruthy()
})
test.each(['codex', 'claude-code'].flatMap(agent => [false, true].map(working => ({ agent, working }))))(
  'slash send reads back $agent before Enter (working=$working)', async ({ agent, working }) => {
  mock.agent = agent
  if (working) mock.state = 'working'
  const prompt = (draft = '') => agent === 'codex'
    ? show(['› ' + draft, '? for shortcuts'])
    : show(['──────────', '❯ ' + draft, '──────────', '? for shortcuts'], 1)
  prompt()
  const { generation, slash, action, resumeHere } = await currentPane()
  if (working) expect(resumeHere).toBeUndefined()
  expect(slash).toBeTruthy()
  mock.write.mockImplementationOnce(() => prompt('/goal clear'))
  await execute({ ...request, generation, action, slash, agent, op: 'slash.send', text: '/goal clear', confirmed: true }, connected)
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~/goal clear\x1b[201~', '\r'])
})
async function workingEffort(text = '/effort', agent = 'claude-code') {
  mock.agent = agent
  publish('working')
  const { generation, action, slash } = await currentPane()
  return { ...request, generation, action, slash, agent, op: 'slash.send' as const, text }
}

test.each(['before arrival', 'after inventory', 'during liveness'])('Claude effort survives one direct completion %s', async when => {
  const q = await workingEffort(when === 'during liveness' ? '/effort high' : '/effort')
  const draw = (value: string) => show(['──────────', '❯ ' + value, '──────────', '? for shortcuts'], 1)
  draw('')
  if (when === 'during liveness') mock.aliveCheck.mockImplementationOnce(async () => { publish('idle'); return true })
  else {
    publish('idle')
    if (when === 'after inventory') expect((await currentPane()).slash).not.toBe(q.slash)
  }
  mock.write.mockImplementationOnce(() => draw(q.text))
  await execute(q, connected)
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~' + q.text + (q.text === '/effort' ? ' ' : '') + '\x1b[201~', '\r'])
  await expect(execute(q, connected)).rejects.toThrow()
  expect(mock.write).toHaveBeenCalledTimes(2)
})

test.each(['action', 'slash', 'generation', 'revision', 'blocked', 'unknown', 'another turn', 'expired', 'draft', 'menu',
  'other command', 'other argument', 'codex', 'disconnect'])('Claude effort completion exception refuses %s', async reason => {
  const q = await workingEffort('/effort high', reason === 'codex' ? 'codex' : 'claude-code')
  if (reason === 'blocked' || reason === 'unknown') publish(reason)
  publish('idle')
  if (reason === 'another turn') { publish('working'); publish('idle') }
  if (reason === 'action') q.action = undefined
  if (reason === 'slash') q.slash = (await currentPane()).slash
  if (reason === 'generation') mock.generation = 'run2'
  if (reason === 'revision') typing.getState().clearTyping('secret')
  if (reason === 'draft') mock.draft = true
  if (reason === 'menu') mock.held = { kind: 'dialog', view: 'menu' }
  if (reason === 'other command') q.text = '/model'
  if (reason === 'other argument') q.text = '/effort high extra'
  if (reason === 'disconnect') clearPeerCatalogs()
  const clock = reason === 'expired' ? vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10000) : undefined
  try {
    await expect(execute(q, connected)).rejects.toThrow()
    expect(mock.write).not.toHaveBeenCalled()
  } finally { clock?.mockRestore() }
})

test('Claude effort never retries or sends Enter when the turn ends after paste', async () => {
  const q = await workingEffort('/effort high')
  mock.write.mockImplementationOnce(() => publish('idle'))
  await expect(execute(q, connected)).rejects.toThrow('Enter was not sent')
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~/effort high\x1b[201~'])
})

test('working Codex defers /compact via Tab exactly once', async () => {
  mock.agent = 'codex'
  mock.state = 'working'
  show(['› Explain this codebase', '? for shortcuts'])
  const { generation, action, slash } = await currentPane()
  mock.write.mockImplementationOnce(() => show(['› /compact', '? for shortcuts']))
    .mockImplementationOnce(() => show(['› Explain this codebase', '? for shortcuts']))
  const reply = await execute({ ...request, generation, slash, action, agent: 'codex', op: 'slash.send', text: '/compact' }, connected)
  expect(reply.note).toContain('Codex queue')
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~/compact\x1b[201~', '\t'])
})

test.each(['changed turn', 'approval'])('working Codex never sends Tab into a %s', async reason => {
  mock.agent = 'codex'
  mock.state = 'working'
  show(['› Explain this codebase', '? for shortcuts'])
  const { generation, action, slash } = await currentPane()
  mock.write.mockImplementationOnce(() => {
    if (reason === 'changed turn') mock.state = 'idle'
    show(reason === 'approval' ? ['Allow command?', '› 1. Yes', '2. No'] : ['› /compact', '? for shortcuts'])
  })
  const command = { ...request, generation, action, slash, agent: 'codex', op: 'slash.send' as const, text: '/compact' }
  await execute(command, connected).catch(() => undefined)
  expect(mock.write).toHaveBeenCalledTimes(1)
  expect(mock.write.mock.calls[0][2]).toContain('/compact')
})

test('a send in a hidden window waits for the late redraw before Enter', async () => {
  mock.agent = 'codex'
  const prompt = (draft = '') => show(['› ' + draft, '? for shortcuts'])
  prompt()
  const { generation, slash } = await currentPane()
  vi.mocked(sleep).mockClear()
  mock.write.mockImplementationOnce(() => { setTimeout(() => prompt('/goal clear'), 1100) })
  await execute({ ...request, generation, slash, agent: 'codex', op: 'slash.send', text: '/goal clear', confirmed: true }, connected)
  expect(mock.write.mock.lastCall?.[2]).toBe('\r')
  expect(vi.mocked(sleep).mock.calls.length).toBeGreaterThan(8)
})
test.each(['agent', 'token', 'working', 'blocked', 'dirty', 'unsafe', 'confirmation', 'stale', 'menu', 'echo', 'changed'])(
  'slash send refuses %s without holding or committing any choice', async reason => {
    show(['› Explain this codebase', '? for shortcuts'])
    const { generation, slash } = await currentPane()
    const command = {
      ...request, generation, slash, op: 'slash.send' as const, agent: 'codex', text: '/persistent', confirmed: true,
    }
    if (reason === 'agent') command.agent = 'claude-code'
    if (reason === 'token') command.slash = undefined
    if (reason === 'working' || reason === 'blocked') mock.state = reason
    if (reason === 'dirty') show(['› typed on the PC', '? for shortcuts'])
    if (reason === 'unsafe') command.text = '/goal clear\r'
    if (reason === 'confirmation') command.confirmed = false
    if (reason === 'stale') mock.since++
    if (reason === 'menu') mock.aliveCheck.mockImplementationOnce(async () => { askCodex(); return true })
    if (reason === 'echo') mock.write.mockImplementationOnce(() => show(['› /permissions']))
    if (reason === 'changed') {
      mock.write.mockImplementationOnce(() => show(['› /persistent']))
      mock.aliveCheck.mockResolvedValueOnce(true).mockImplementationOnce(async () => { askCodex(); return true })
    }
    await expect(execute(command, connected)).rejects.toThrow()
    expect(mock.write.mock.calls.map(call => call[2])).toEqual(
      reason === 'echo' || reason === 'changed' ? ['\x1b[200~/persistent \x1b[201~'] : [],
    )
  },
)
test.each(['codex', 'claude-code'])('blocked %s sends ordinary text through framed prompts', async agent => {
  mock.agent = agent
  const rule = '────────────────────────────'
  const draw = (reply = '') => agent === 'codex'
    ? show([rule, '› ' + reply, rule, reply ? '' : '? for shortcuts'], 1)
    : show([rule, '❯ ' + reply, rule, 'Opus 5.5 ctx 412k/1.0M 41%', 'mcp ✓', '? for shortcuts'], 1)
  draw()
  const q = await blockedRequest('Ordinary')
  expect((await currentPane()).input).toBe('message')
  mock.write.mockImplementationOnce(() => draw('Ordinary'))
  await expect(execute(q, connected)).resolves.toEqual({ id: request.id, note: 'Sent to pane' })
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~Ordinary\x1b[201~', '\r'])
})
test.each([true, false])('slash bare Codex /goal avoids argument completion and verifies selection (%s)', async exact => {
  const rule = '────────────────────────────'
  show([rule, '› Explain this codebase', rule, 'GPT-6-Sol default · Context 100% left',
    '← for agents · ? for shortcuts     ⚠ 1 warning · f2 to view'], 1)
  const { generation, slash } = await currentPane()
  mock.write.mockImplementationOnce(() => show([
    exact ? '› /goal  use persistent mode for long-running tasks' : '› clear',
    rule, '› /goal', rule, 'GPT-6-Sol default · Context 100% left', '⚠ 2 warnings · f2 to view',
  ], 2))
  const result = execute({
    ...request, agent: 'codex', generation, slash, op: 'slash.send', text: '/goal', confirmed: true,
  }, connected)
  if (exact) await expect(result).resolves.toMatchObject({ id: request.id })
  else await expect(result).rejects.toThrow('Enter was not sent')
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~/goal\x1b[201~', ...(exact ? ['\r'] : [])])
})
test.each([
  ['/goal', '  [<condition> | clear]'], ['/context', '  [all]'], ['/cost', ''],
  ['/goal clear', ''], ['/goal Check tests', ''],
])('slash Claude auto mode reads back %s before Enter', async (text, hint) => {
  mock.agent = 'claude-code'
  const rule = '────────────────────────────'
  const footer = '⏵⏵ auto mode on (shift+tab to cycle)'
  show([rule, '❯', rule, footer + ' · ← for agents'])
  const { generation, slash } = await currentPane()
  mock.write.mockImplementationOnce(() => show([rule, '❯\u00a0' + text + hint, rule, footer]))
  await execute({
    ...request, agent: mock.agent, generation, slash, op: 'slash.send', text,
    confirmed: text === '/goal clear' || undefined,
  }, connected)
  const suffix = text.includes(' ') ? '' : ' '
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~' + text + suffix + '\x1b[201~', '\r'])
})

test.each(['codex', 'claude-code'])('idle pane cannot replace a session with queued work in %s', async agent => {
  mock.agent = agent
  queuedScreen(agent)
  const pane = await currentPane()
  expect(pane.cliQueue).toBeDefined()
  expect(pane.resumeHere).toBeUndefined()
})

function queuedScreen(agent: string, text = 'First request', key = true) {
  const rule = '─'.repeat(49)
  if (agent === 'claude-code') {
    show(['❯ ' + text, '  ⎿  Queued' + (key ? ' · ctrl+x ctrl+s to send now' : ''), '', '✶ Working…', '',
      rule, '❯\u00a0Press up to edit queued messages', rule, '  ⏵⏵ auto mode on · esc to interrupt'], 6)
    mock.view!.plain = i => i === 6 ? '❯\u00a0' : mock.view!.rows[i]
  } else {
    show(['• Working (4s • esc to interrupt)', '', '• Messages to be submitted after next tool call',
      key ? '  (press esc to interrupt and send immediately)' : '', '  ↳ ' + text, rule, '› Explain this codebase', rule,
      '  gpt-5 default · ~\\work'], 6)
  }
  mock.view!.cols = 49
}

test('CLI queue accepts a scrolled Claude attachment in a named branch without the unreadable-field fallback', async () => {
  mock.agent = 'claude-code'
  mock.state = 'working'
  mock.stuck = true
  const { action, generation } = await currentPane()
  const path = 'C:/Users/Test/AppData/Local/Temp/swarmterm-phone-123/attachment.jpg'
  phone.save.mockResolvedValueOnce(path)
  const { handle } = await execute({ id: 'upload', workspaceId: 'one', paneId: 'pane', generation, op: 'attachment.upload',
    name: 'screenshot.jpg', size: 1, data: 'QQ==', offset: 0 }, connected)
  const text = 'Review the attachment and identify the issue. '.repeat(4).trim()
  mock.write.mockImplementationOnce(() => {
    show(['✶ Working…', '─── ↑ 4 more ────────────── continue (Branch 4) ─', '  the issue.',
      '  "' + path.slice(0, 45), '  ' + path.slice(45) + '" ', '─'.repeat(49), '  ⏵⏵ auto mode on (shift+tab to cycle)'], 4)
    mock.view!.cols = 49
  }).mockImplementationOnce(() => queuedScreen(mock.agent))
  const reply = await execute({ ...request, text, action, generation, attachments: [handle!] }, connected)
  expect(reply.queued).toBe(true)
  expect((await currentPane()).anyway).toBeUndefined()
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~' + text + ' "' + path + '"\x1b[201~', '\r'])
})

test.each(['claude-code', 'codex'])('CLI queue %s acknowledges the cleared field after Enter and offers a guarded shortcut', async agent => {
  mock.agent = agent
  mock.state = 'working'
  mock.stuck = true
  const { action, generation } = await currentPane()
  mock.write.mockImplementationOnce(() => {}).mockImplementationOnce(() => queuedScreen(agent))
  const reply = await execute({ ...request, text: 'First request', action, generation }, connected)
  expect(reply).toMatchObject({ queued: true })
  const pane = await currentPane()
  expect(reply.queuedId).toBe(pane.cliQueue?.id)
  expect(pane.cliQueue?.steer).toBe(true)
  expect(pane.anyway).toBeUndefined()
  expect(JSON.stringify(pane)).not.toContain('First request')
  const steer = { ...request, action, generation, text: undefined, op: 'queue.steer' as const, queue: pane.cliQueue!.id }
  await expect(execute(steer, connected)).rejects.toThrow()
  await execute({ ...steer, confirmed: true }, connected)
  await expect(execute({ ...steer, confirmed: true }, connected)).rejects.toThrow()
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~First request\x1b[201~', '\r', agent === 'codex' ? '\x1b' : '\x18\x13'])
})

test.each(['claude-code', 'codex'])('CLI queue %s invalidates consent after a change, never guesses a shortcut or answers a dialog', async agent => {
  mock.agent = agent
  mock.state = 'working'
  queuedScreen(agent)
  const { action, generation, cliQueue } = await currentPane()
  const steer = { ...request, action, generation, text: undefined, op: 'queue.steer' as const, queue: cliQueue!.id, confirmed: true }
  queuedScreen(agent, 'Another request')
  await expect(execute(steer, connected)).rejects.toThrow()
  queuedScreen(agent, 'Another request', false)
  const noKey = (await currentPane()).cliQueue
  expect(noKey?.steer).toBeUndefined()
  await expect(execute({ ...steer, queue: noKey!.id }, connected)).rejects.toThrow()
  queuedScreen(agent)
  const latest = (await currentPane()).cliQueue!
  mock.aliveCheck.mockImplementationOnce(async () => { mock.requestedAt = Date.now(); mock.requested = true; return true })
  await expect(execute({ ...steer, queue: latest.id }, connected)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
})

const claudeCommand = (text: string, ...footer: string[]) => {
  const rule = '─'.repeat(49)
  show(['─'.repeat(27) + ' continue (Branch 2) ─', '❯\u00a0' + text, rule, ...footer], 1)
  mock.view!.cols = 49
}
const models = ['    default     Opus 5.6 · For complex…', '    opus        For complex work…', '    sonnet      Most efficient…']
const selectModel = () => show(['▔'.repeat(49), 'Select model', '❯ 1. Default', '  2. Opus', '←/→ to adjust · enter to save · esc to cancel'])

test.each([
  ['/model', '  [model]', models],
  ['/model opus', '', [models[1]]],
  ['/effort', '  [low|medium|high|xhigh|max|auto]', ['    low     Less reasoning']],
  ['/effort high', '', ['    high     More reasoning']],
] as const)('slash Claude reads %s when completion covers the mode and opens the CLI menu', async (text, hint, options) => {
  mock.agent = 'claude-code'
  claudeCommand('', '⏵⏵ auto mode on (shift+tab to cycle)')
  const { generation, slash } = await currentPane()
  mock.write.mockImplementationOnce(() => claudeCommand(text + hint, ...options))
    .mockImplementationOnce(selectModel)
  await execute({ ...request, agent: mock.agent, generation, slash, op: 'slash.send', text }, connected)
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~' + text + (hint ? ' ' : '') + '\x1b[201~', '\r'])
  expect((await currentPane()).menu?.id).toBeTruthy()
})

test.each([
  ['/model  [model] extra', models],
  ['/model  [model]', ['⏸ plan mode on', ...models]],
  ['/model  [model]', ['unrelated footer']],
  ['/model  [model]', ['Enter to confirm · Esc to cancel']],
] as const)('slash Claude refuses changed command or mode: %s %j', async (row, footer) => {
  mock.agent = 'claude-code'
  claudeCommand('', '⏵⏵ auto mode on')
  const { generation, slash } = await currentPane()
  mock.write.mockImplementationOnce(() => claudeCommand(row, ...footer))
  await expect(execute({ ...request, agent: mock.agent, generation, slash, op: 'slash.send', text: '/model' }, connected)).rejects.toThrow()
  expect(mock.write).toHaveBeenCalledTimes(1)
})

test('slash Claude recovers a stranded /model via a confirmed Send it without another paste', async () => {
  mock.agent = 'claude-code'
  claudeCommand('/model  [model]', ...models)
  const { generation, draft } = await currentPane()
  const send = { id: 'recover', op: 'draft.send' as const, workspaceId: 'one', paneId: 'pane', generation, draft: draft!.id }
  await expect(execute(send, connected)).rejects.toThrow()
  mock.write.mockImplementationOnce(selectModel)
  await execute({ ...send, confirmed: true }, connected)
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\r'])
  expect((await currentPane()).menu?.id).toBeTruthy()
})

test('phone files advertise only live agent panes', async () => {
  expect((await currentPane()).files).toBe(true)
  mock.alive = false
  expect((await currentPane()).files).toBeUndefined()
})

const phone = vi.hoisted(() => ({ search: vi.fn(), save: vi.fn(), image: vi.fn() }))
vi.mock('@/tauri/remote-files', () => ({ searchProject: phone.search, saveAttachment: phone.save, readAttachmentImage: phone.image }))

function uploadRequest() {
  return { ...request, op: 'attachment.upload' as const, text: undefined,
    name: 'picture.PNG', offset: 0, size: 1, data: 'YQ==' }
}

test('phone files search pins the spawn, project and consent through native lookup', async () => {
  const q = { ...request, op: 'file.search' as const, text: 'main' }
  const matches = [{ path: 'src/Main.ts', directory: false }]
  phone.search.mockResolvedValueOnce(matches)
  expect(await execute(q, () => true)).toEqual({ id: q.id, matches })
  expect(phone.search).toHaveBeenCalledWith(
    { terminalId: 'secret', spawnId: 'run1', expectedCwd: 'private path' }, 'main')
  await expect(execute({ ...q, text: 'x'.repeat(129) }, () => true)).rejects.toThrow()
  phone.search.mockImplementationOnce(() => { mock.generation = 'run2'; return matches })
  await expect(execute(q, () => true)).rejects.toThrow()
})

test('phone files consume a complete upload once and send an attachment alone without disclosing paths', async () => {
  clearPeerCatalogs()
  const q = { ...uploadRequest(), size: 65537, data: btoa('a'.repeat(65536)) }
  const response = await execute(q, () => true)
  expect(response).toEqual({ id: q.id, handle: expect.stringMatching(/^[a-f0-9]{64}$/) })
  const handle = response.handle!
  const send = { ...request, text: '', attachments: [handle] }
  await expect(execute(send, () => true)).rejects.toThrow()
  await expect(execute({ ...q, offset: 1, handle }, () => true)).rejects.toThrow()
  expect(await execute({ ...q, offset: 65536, data: 'Yg==', handle }, () => true)).toEqual(response)
  phone.save.mockResolvedValueOnce('C:/private path/attachment.png')
  expect(await execute(send, () => true)).toEqual({ id: q.id, note: 'Sent to pane' })
  expect(phone.save).toHaveBeenCalledWith(expect.anything(), { extension: 'png', chunks: [q.data, 'Yg=='] }, q.paneId)
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~"C:/private path/attachment.png"\x1b[201~', '\r'])
  await expect(execute(send, () => true)).rejects.toThrow()
  expect(mock.write).toHaveBeenCalledTimes(2)
})

test('only a new Codex image row on the same watch can claim the consumed upload handle', async () => {
  clearPeerCatalogs()
  mock.account = 'private-id'
  mock.session = 'recorded'
  request.generation = await generation()
  const { handle } = await execute(uploadRequest(), connected)
  phone.save.mockResolvedValueOnce('C:/private path/attachment.png')
  const earlier = new Date(Date.now() - 3000).toISOString()
  await execute({ ...request, text: '', attachments: [handle!] }, connected)
  const at = new Date().toISOString()
  const row = { role: 'user', text: '[Image #1]', key: 'new', at, codexImage: true }
  const read = { ...request, op: 'thread.get' as const, text: undefined }
  const cursor = { version: 'before-image' }
  const page = async (rows: object[], watch = true) => {
    mock.read.mockResolvedValueOnce(['version', { messages: rows, found: true, truncated: false }])
    return (await execute(read, connected, watch ? cursor : undefined)).page!.messages
  }
  expect((await page([{ ...row, at: earlier }]))[0].imageReceipt).toBeUndefined()
  expect(mock.read.mock.calls.at(-1)![3]).toBeUndefined()
  expect((await page([row], false))[0].imageReceipt).toBeUndefined()
  expect((await page([{ ...row, codexImage: undefined }]))[0].imageReceipt).toBeUndefined()
  expect((await page([{ ...row }]))[0].imageReceipt).toBe(handle)
  expect((await page([{ ...row, key: 'another' }]))[0].imageReceipt).toBeUndefined()
})

test.each(['typed', 'generation', 'peer', 'duplicate', 'expired', 'queued'])('cannot claim an image receipt after a change (%s)', async change => {
  clearPeerCatalogs()
  mock.account = 'private-id'
  mock.session = 'recorded'
  request.generation = await generation()
  const { handle } = await execute(uploadRequest(), connected)
  phone.save.mockResolvedValueOnce('C:/private path/attachment.png')
  if (change === 'queued') {
    queuedScreen('codex', '[Image #1]')
    expect((await currentPane()).cliQueue).toBeDefined()
    // A nonempty composer no longer exposes the prior queue.
    mock.write.mockImplementationOnce(() => { mock.view = undefined })
  }
  await execute({ ...request, text: '', attachments: [handle!] }, connected)
  const at = new Date().toISOString()
  if (change === 'typed') typing.getState().noteInput('secret', 'a')
  if (change === 'peer') clearPeerCatalogs({ keepSavedChats: true })
  if (change === 'generation') mock.generation = 'run2'
  const row = { role: 'user', key: 'one', text: '[Image #1]', at, codexImage: true }
  const messages = change === 'duplicate' ? [row, { ...row, key: 'two' }] : [row]
  mock.read.mockResolvedValueOnce(['version', { messages, found: true, truncated: false }])
  const time = change === 'expired' ? vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120000) : undefined
  try {
    const read = { ...request, generation: await generation(), op: 'thread.get' as const, text: undefined }
    expect((await execute(read, connected, {})).page!.messages.every(m => !m.imageReceipt)).toBe(true)
  } finally { time?.mockRestore() }
})

test('phone files reject malformed uploads, invalid references, blocked sends and slash mixing', async () => {
  clearPeerCatalogs()
  const q = uploadRequest()
  for (const patch of [{ name: '../x.png' }, { name: 'test.exe' }, { size: 8388609 }, { size: 0 }, { data: '!' },
    { size: 2 }, { offset: 1 }, { generation: 'stale' }, { handle: 'fake' }]) {
    await expect(execute({ ...q, ...patch }, () => true)).rejects.toThrow()
  }
  const handle = (await execute(q, () => true)).handle!
  const send = { ...request, attachments: [handle] }
  for (const attachments of [[], [handle, handle], [handle, 'invalid'], Array(5).fill(handle)]) {
    await expect(execute({ ...send, attachments }, () => true)).rejects.toThrow()
  }
  await expect(execute({ ...send, text: ' /quit' }, () => true)).rejects.toThrow()
  await expect(execute({ ...send, op: 'slash.send' }, () => true)).rejects.toThrow()
  mock.question = 'Approve?'
  const action = (await currentPane()).action
  await expect(execute({ ...send, action }, () => true)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
})

test('phone files revoke on reconnect, expiry, generation change or loss of consent during save', async () => {
  clearPeerCatalogs()
  const stage = async () => ({ ...request, attachments: [(await execute(uploadRequest(), () => true)).handle!] })
  const revoked = await stage()
  clearPeerCatalogs({ keepSavedChats: true })
  await expect(execute(revoked, () => true)).rejects.toThrow()
  const expired = await stage()
  const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300001)
  try {
    await expect(execute(expired, () => true)).rejects.toThrow()
  } finally { time.mockRestore() }
  const stale = await stage()
  mock.generation = 'run2'
  request.generation = await generation()
  await expect(execute({ ...stale, generation: request.generation }, () => true)).rejects.toThrow()
  let active = true
  phone.save.mockImplementationOnce(() => { active = false; return 'C:/tmp/file.png' })
  await expect(execute(await stage(), () => active)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
  clearPeerCatalogs()
})

test('phone files bound staging and reject handles after a workspace directory change', async () => {
  clearPeerCatalogs()
  const q = uploadRequest()
  const { handle } = await execute(q, connected)
  for (let n = 1; n < 8; n++) await execute(q, connected)
  // Two interrupted sends must not block the next one.
  const { handle: ninth } = await execute(q, connected)
  await expect(execute({ ...request, attachments: [handle!] }, connected)).rejects.toThrow('expired')
  expect(ninth).toBeTruthy()
  mock.workspaces = [{ ...snapshot(), cwd: 'other project' }]
  const current = await generation()
  expect(current).not.toEqual(request.generation)
  await expect(execute({ ...request, generation: current, attachments: [ninth!] }, connected)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
  clearPeerCatalogs()
})

test.each([
  ['attachment-limit', 'storage is full'], ['attachment-target', 'pane changed'], ['C:/private path/x denied', 'could not store'],
])('phone files explain why the PC refused a copy: %s', async (cause, text) => {
  const { handle } = await execute(uploadRequest(), connected)
  phone.save.mockRejectedValueOnce(cause)
  const error = await execute({ ...request, attachments: [handle!] }, connected).catch(reason)
  expect(error).toContain(text)
  expect(error).toMatch(/^Not sent\./)
  expect(error).not.toContain('private')
  expect(mock.write).not.toHaveBeenCalled()
  const unsupported = { ...uploadRequest(), name: 'private.exe' }
  expect(await execute(unsupported, connected).catch(reason)).toMatch(/^Not sent\. .*type/)
  mock.question = 'Approve?'
  expect(await execute(uploadRequest(), connected).catch(reason)).toMatch(/^Not sent\. .*changed/)
})

for (const change of ['new turn', 'desktop input']) {
  test('phone files stay usable in the same conversation after ' + change, async () => {
    clearPeerCatalogs()
    const { handle } = await execute(uploadRequest(), connected)
    const first = { ...uploadRequest(), size: 65537, data: btoa('a'.repeat(65536)) }
    const partial = await execute(first, connected)
    phone.search.mockImplementationOnce(async () => {
      if (change === 'new turn') {
        mock.state = 'working'
        mock.since++
        await currentPane()
        mock.state = 'idle'
        mock.since++
      } else {
        typing.getState().noteInput('secret', 'a')
        typing.getState().clearTyping('secret')
      }
      return []
    })
    expect(await execute({ ...request, op: 'file.search' }, connected)).toEqual({ id: 'a', matches: [] })
    expect(await execute({ ...first, offset: 65536, data: 'Yg==', handle: partial.handle }, connected)).toMatchObject(partial)
    phone.save.mockResolvedValue('C:/tmp/file.png')
    await execute({ ...request, attachments: [handle!, partial.handle!] }, connected)
    expect(mock.write).toHaveBeenCalledTimes(2)
    clearPeerCatalogs()
  })
}

/** Publish a detector state the way the store does. */
function publish(state: string) {
  const prev = { byId: { secret: { state: mock.state, sinceMs: mock.since } } }
  mock.state = state
  mock.since++
  for (const listener of mock.stateListeners) listener({ byId: { secret: { state, sinceMs: mock.since } } }, prev)
}
/** Let the desktop see the empty prompt, as it does before any command. */
async function seePrompt() {
  const rows = ['───', mock.agent === 'codex' ? '›' : '❯', '───', '? for shortcuts']
  mock.view = { rows, plain: i => rows[i], cursor: 1, cols: 80 }
  publish('idle')
  await currentPane()
}
async function menuRequest(fields: object) {
  const { generation, menu } = await currentPane()
  return { id: 'k', op: 'menu.key' as const, workspaceId: 'one', paneId: 'pane', generation,
    agent: mock.agent, menu: menu?.id, view: menu?.view, ...fields }
}

async function manualKey() {
  const request = await menuRequest({ key: 'enter', menu: 'manual', confirmed: true })
  const { workspaceId, paneId, generation } = request
  const read = { id: 'm', op: 'pane.read' as const, workspaceId, paneId, generation, manual: true as const }
  const { manualView } = await execute(read, connected)
  return { ...request, menu: 'manual', key: 'enter' as const, confirmed: true, view: manualView }
}

test('manual code entry types exactly once at an empty Claude login, with no Enter or chat send', async () => {
  mock.agent = 'claude-code'
  await seePrompt()
  const rows = ['  Login', '', "  Browser didn't open? Use the URL below", '  to sign in (c to copy)', '',
    'https://claude.ai/oauth/authorize?fixture=1', '', '  Hold Shift while selecting to use your',
    "  terminal's native copy", '', '  Paste code here if prompted', '  > ', '', '  esc to cancel']
  mock.view = { rows, plain: i => rows[i], cursor: 11, cols: 50 }
  mock.screen.mockReturnValue(rows.join('\n'))
  const menu = (await currentPane()).menu
  expect(menu?.held).toBeTruthy()
  await expect(execute(await menuRequest({ text: 'demo' }), connected)).rejects.toThrow()
  const code = 'x'.repeat(256) + '#demo-state'
  const q = { ...await manualKey(), key: undefined, text: code }
  for (const text of ['', ' ', 'x\r', 'x\n', '\x1b[A', 'a b', 'x'.repeat(2049), 'x\u200b'])
    await expect(execute({ ...q, text }, connected)).rejects.toThrow()
  await expect(execute({ ...q, confirmed: false }, connected)).rejects.toThrow()
  await expect(execute({ ...q, key: 'enter' }, connected)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
  const reply = await execute(q, connected)
  expect(mock.write).toHaveBeenCalledWith('secret', 'run1', code)
  expect(JSON.stringify(reply)).not.toContain(code)
  await expect(execute(q, connected)).rejects.toThrow()
  mock.drawn.mockImplementationOnce(async () => { rows[11] = '  > filled' })
  await expect(execute({ ...q, view: reply.manualView }, connected)).rejects.toThrow()
  expect(mock.write).toHaveBeenCalledTimes(1)
})

test('manual controls do not depend on detection, require consent and consume each view once', async () => {
  await seePrompt()
  const revision = automationInputRevision('secret', 0)
  expect((await currentPane()).menu).toBeUndefined()
  const q = await manualKey()
  expect(q.view).toBeTruthy()
  expect((await manualKey()).view).toBe(q.view)
  for (const key of ['enter', 'escape', 'tab', 'space'] as const) {
    await expect(execute({ ...q, key, confirmed: false }, connected)).rejects.toThrow('confirmation')
  }
  for (const patch of [{ key: undefined, text: 'y' }, { key: 'backspace' }, { key: 'pageDown' },
    { key: 'toString' }, { agent: 'wrong' }]) {
    await expect(execute({ ...q, ...patch } as never, connected)).rejects.toThrow()
  }
  expect(mock.write).not.toHaveBeenCalled()
  expect(automationInputRevision('secret', 0)).toEqual(revision)
  let atDrain: number | undefined
  mock.drawn.mockImplementationOnce(async () => { atDrain = automationInputRevision('secret', 0) })
  const reply = await execute({ ...q, key: 'down', confirmed: undefined }, connected)
  expect(atDrain).toBeGreaterThan(revision)
  expect(automationInputSource('secret')).toBe('phone-menu')
  expect(mock.write).toHaveBeenLastCalledWith('secret', 'run1', '\x1b[B')
  expect(reply.manualView).toBeTruthy()
  expect(reply.manualView).not.toEqual(q.view)
  await expect(execute(q, connected)).rejects.toThrow('selection changed')
  await execute({ ...q, view: reply.manualView }, connected)
  expect(mock.write).toHaveBeenLastCalledWith('secret', 'run1', '\r')
  expect(mock.write).toHaveBeenCalledTimes(2)
})

test('manual keys revalidate after the terminal drains, even for an identical-looking question', async () => {
  await seePrompt()
  for (const change of [
    () => { mock.screen.mockReturnValue('different') },
    () => { mock.questions++ },
    () => { typing.setState({ inputRev: { secret: 77 } }) },
    () => { mock.menu = { view: 'highlight only', confirm: false } },
    () => { mock.composing = true },
  ]) {
    const req = await manualKey()
    expect(req.view).toBeTruthy()
    mock.drawn.mockImplementationOnce(async () => { change() })
    await expect(execute(req, connected)).rejects.toThrow()
  }
  expect(mock.write).not.toHaveBeenCalled()
})

test('menu keys are named, reach only an open menu and answer with the redrawn screen', async () => {
  await seePrompt()
  const revision = automationInputRevision('secret', 0)
  expect((await currentPane()).menu).toBeUndefined()
  await expect(execute(await menuRequest({ key: 'down', menu: 'guess', view: 'guess' }), () => true)).rejects.toThrow('No key sent')
  mock.menu = { view: 'first', confirm: false }
  mock.write.mockImplementation(async () => { mock.menu = { view: 'second', confirm: false } })
  const request = await menuRequest({ key: 'down' })
  vi.mocked(sleep).mockClear()
  const reply = await execute(request, () => true)
  expect(automationInputRevision('secret', 0)).toBeGreaterThan(revision)
  expect(automationInputSource('secret')).toBe('phone-menu')
  expect(vi.mocked(sleep).mock.calls.filter(([ms]) => ms === 60)).toHaveLength(1)
  expect(mock.write).toHaveBeenLastCalledWith('secret', 'run1', '\x1b[B')
  expect(reply).toMatchObject({ output: 'visible', menu: { id: request.menu } })
  expect(reply.menu!.view).not.toBe(request.view)
  // Moving on needs only the same menu, a choice the screen it was made on.
  await execute({ ...request, key: 'up' }, () => true)
  await expect(execute({ ...request, key: 'enter' }, () => true)).rejects.toThrow('selection changed')
  expect(mock.write).toHaveBeenCalledTimes(2)
  await execute({ ...request, key: 'enter', view: reply.menu!.view }, () => true)
  expect(mock.write).toHaveBeenLastCalledWith('secret', 'run1', '\r')
  await execute(await menuRequest({ text: 's' }), () => true)
  expect(mock.write).toHaveBeenLastCalledWith('secret', 'run1', 's')
  for (const fields of [{}, { key: '\r' }, { key: 'enter', text: 'x' }, { key: 'toString' }, { text: '' },
    { text: 'a\x1b[B' }, { text: 'a\rb' }, { text: 'a\u202eb' }, { text: 'x'.repeat(201) }])
    await expect(execute({ ...(await menuRequest({})), ...fields } as never, () => true)).rejects.toThrow()
  await expect(execute(await menuRequest({ key: 'up', agent: 'claude-code' }), () => true)).rejects.toThrow()
  expect(mock.write).toHaveBeenCalledTimes(4)
})

test('in a hidden window a menu key waits for the late redraw', async () => {
  await seePrompt()
  mock.menu = { view: 'first', confirm: false }
  const request = await menuRequest({ key: 'down' })
  vi.stubGlobal('document', { visibilityState: 'hidden' })
  try {
    mock.write.mockImplementationOnce(() => { setTimeout(() => { mock.menu = { view: 'second', confirm: false } }, 1000) })
    const reply = await execute(request, () => true)
    expect(reply.menu!.view).not.toBe(request.view)
  } finally {
    vi.unstubAllGlobals()
  }
})

test('a menu key is judged against output that was still waiting to be drawn', async () => {
  await seePrompt()
  mock.menu = { view: 'first', confirm: false }
  const request = await menuRequest({ key: 'enter' })
  mock.drawn.mockImplementationOnce(async () => { mock.menu = { view: 'second', confirm: false } })
  await expect(execute(request, () => true)).rejects.toThrow('selection changed')
  expect(mock.write).not.toHaveBeenCalled()
})

test('scrollback Claude review stays pageable without an active choice or draft', async () => {
  mock.agent = 'claude-code'
  const rows = ['─────', '❯ old text', '─────', '    Waiting for your answer (ctrl+end) ↓ ']
  mock.view = { rows, plain: i => rows[i], cursor: 1, cols: 44 }
  expect(remoteInput(mock.agent, mock.view).input).toBe('wait')
  expect((await currentPane()).menu).toMatchObject({ pages: true, review: true })
  expect((await manualKey()).view).toBeUndefined()
  for (const key of ['enter', 'escape', 'up', 'down']) {
    await expect(execute(await menuRequest({ key, confirmed: true }), connected)).rejects.toThrow()
  }
  expect(mock.write).not.toHaveBeenCalled()
  mock.write.mockImplementationOnce(() => {
    mock.view = undefined
    mock.held = { kind: 'request', view: 'clipped' }
  })
  const result = await execute(await menuRequest({ key: 'pageDown' }), connected)
  expect(result.menu?.review).toBeUndefined()
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[6~'])
})

test('scrollback page keys require a clipped dialog and the exact view', async () => {
  mock.agent = 'claude-code'
  mock.held = { kind: 'request', view: 'plain' }
  await expect(execute(await menuRequest({ key: 'pageUp' }), connected)).rejects.toThrow()
  mock.held = { kind: 'request', view: 'clipped' }
  await expect(execute(await menuRequest({ key: 'pageDown', view: 'old' }), connected)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
  for (const key of ['pageUp', 'pageDown']) {
    mock.held = { kind: 'request', view: 'clipped' }
    mock.write.mockImplementationOnce(() => { mock.held = { kind: 'request', view: 'next' } })
    await execute(await menuRequest({ key }), connected)
  }
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[5~', '\x1b[6~'])
})

test('a request raised during a turn rejects text and unconfirmed choices', async () => {
  mock.menu = { view: 'menu', confirm: false }
  publish('unknown')
  publish('idle')
  // Idle also covers unknown screens. Only the prompt itself counts.
  expect((await currentPane()).menu).toMatchObject({ held: 'dialog', confirm: true })
  mock.menu = undefined
  await seePrompt()
  mock.menu = { view: 'menu', confirm: false }
  publish('blocked')
  const request = await menuRequest({ key: 'enter' })
  expect(request.menu).toBeTruthy()
  // The same picture after a turn could be an approval: nothing is chosen
  // without a separate confirmation.
  for (const state of ['working', 'unknown', 'idle', 'blocked']) {
    publish(state)
    expect((await currentPane()).menu).toMatchObject({ held: 'dialog', confirm: true })
    await expect(execute(await menuRequest({ key: 'enter' }), () => true)).rejects.toThrow('No key sent')
  }
  mock.held = { kind: 'request', view: 'approval' }
  expect((await currentPane()).menu).toMatchObject({ held: 'request', confirm: true })
  for (const input of [{ key: 'tab' }, { text: '1' }, { key: 'space' }])
    await expect(execute(await menuRequest({ ...input, confirmed: true }), () => true)).rejects.toThrow('does not accept that key')
  await expect(execute(await menuRequest({ key: 'escape' }), () => true)).rejects.toThrow('needs a confirmation')
  await expect(execute(await menuRequest({ key: 'escape', confirmed: true, menu: 'old' }), () => true)).rejects.toThrow('No key sent')
  expect(mock.write).not.toHaveBeenCalled()
  await execute(await menuRequest({ key: 'escape', confirmed: true }), () => true)
  expect(mock.write).toHaveBeenCalledWith('secret', 'run1', '\x1b')
})

test.each(['claude-code', 'codex'])('%s trust request takes arrows and a confirmed Enter only on the current selection', async agent => {
  mock.agent = agent
  function trust(first: boolean) {
    const claude = agent === 'claude-code'
    const marker = claude ? '❯' : '›'
    show([
      ...(claude ? ['Quick safety check:', 'Is this a project you', 'created or one you trust?']
        : ['> You are in example', 'Do you trust the contents', 'of this directory?']),
      (first ? marker : ' ') + (claude ? ' 1. Yes, I trust this' : ' 1. Yes, continue'),
      ...(claude ? ['    folder'] : []),
      (first ? ' ' : marker) + ' 2. No, exit',
      'Enter to confirm · Esc to', 'cancel',
    ])
  }
  trust(true)
  expect((await currentPane()).menu).toMatchObject({ held: 'request', confirm: true })
  const enter = await menuRequest({ key: 'enter', confirmed: true })
  await expect(execute({ ...enter, confirmed: undefined }, connected)).rejects.toThrow('needs a confirmation')
  mock.write.mockImplementationOnce(() => trust(false))
  await execute(await menuRequest({ key: 'down' }), connected)
  await expect(execute(enter, connected)).rejects.toThrow('selection changed')
  mock.write.mockImplementationOnce(() => trust(true))
  await execute(await menuRequest({ key: 'up' }), connected)
  mock.write.mockImplementationOnce(() => { mock.view = undefined })
  await execute(await menuRequest({ key: 'enter', confirmed: true }), connected)
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[B', '\x1b[A', '\r'])
})

test('any dialog and a lasting unknown screen can be left from the phone, whatever the status says', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    for (const state of ['idle', 'working']) {
      publish(state)
      mock.held = { kind: 'dialog', view: 'offer' }
      typing.getState().markDraft('secret', Date.now()) // keys pressed in the menu on the PC
      const request = await menuRequest({ key: 'escape', confirmed: true })
      mock.held = { kind: 'dialog', view: 'offer, one second later' }
      await execute(request, () => true)
      expect(mock.write).toHaveBeenLastCalledWith('secret', 'run1', '\x1b')
      mock.held = undefined
      expect((await currentPane()).menu).toBeUndefined()
    }
    mock.held = { kind: 'other', view: 'viewer' }
    expect((await currentPane()).menu).toBeUndefined() // maybe just a redraw
    vi.advanceTimersByTime(1500)
    expect((await currentPane()).menu).toMatchObject({ held: 'other', confirm: true })
    await execute(await menuRequest({ key: 'escape', confirmed: true }), () => true)
    expect(mock.write).toHaveBeenCalledTimes(3)
  } finally {
    vi.useRealTimers()
  }
})

test.each(['idle', 'working'])('a dialog older than the connection locks nothing while %s: Esc, then the message', async state => {
  // The generation is new, so this pane was never seen at its prompt.
  mock.generation = 'run9'
  mock.held = { kind: 'dialog', view: 'setup' }
  mock.menu = { view: 'setup', confirm: false }
  mock.state = state
  mock.since = 500
  clearPeerCatalogs()
  const pane = await currentPane()
  expect(pane.menu).toEqual({ id: expect.any(String), view: expect.any(String), held: 'dialog', confirm: true })
  const send = { ...request, generation: pane.generation, action: pane.action }
  await expect(execute(send, connected)).rejects.toThrow('Not sent. A menu or dialog is open')
  for (const input of [{ key: 'tab' }, { text: '1' }])
    await expect(execute(await menuRequest({ ...input, confirmed: true }), connected)).rejects.toThrow('does not accept that key')
  await expect(execute(await menuRequest({ key: 'escape' }), connected)).rejects.toThrow('needs a confirmation')
  expect(mock.write).not.toHaveBeenCalled()
  mock.write.mockImplementationOnce(() => { mock.held = mock.menu = undefined })
  expect((await execute(await menuRequest({ key: 'escape', confirmed: true }), connected)).menu).toBeUndefined()
  await execute(send, connected)
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b', '\x1b[200~Hi<ESC>[201~\x1b[201~', '\r'])
})

// The incident: the CLI opened its own setup dialog in an idle pane, took
// the message as keys of that dialog and the phone read "Sent to pane".
const prompt = (text = '') => ['─────', '❯ ' + text, '─────', '⏵⏵ auto mode on (shift+tab to cycle)']
const SETUP = ['▔'.repeat(40), '  Teach auto mode about your environment?', '', '  ❯ Also scan shell history     on',
  '    Continue', '', '  ↑/↓ to navigate · space to toggle · esc to cancel']
test.each(['before the phone connected', 'after the phone saw the prompt'])(
  'a setup dialog the CLI opened %s blocks messages until Esc, and then the message arrives', async when => {
    mock.agent = 'claude-code'
    mock.generation = 'incident ' + when
    clearPeerCatalogs()
    const seen = when.startsWith('after')
    if (seen) await seePrompt()
    show(SETUP)
    const pane = await currentPane()
    expect(pane.status).toBe('idle')
    expect(pane.menu).toMatchObject(seen ? { confirm: true } : { confirm: true, held: 'dialog' })
    const send = { ...request, generation: pane.generation, text: 'Fix the tests' }
    await expect(execute(send, connected)).rejects.toThrow(/^Not sent\. A menu .*Close it with Esc/)
    // Nothing here can start the scan or change a setting by accident.
    for (const input of [{ key: 'enter' }, { key: 'space' }, { text: 'y' }])
      await expect(execute(await menuRequest(input), connected)).rejects.toThrow('No key sent')
    expect(mock.write).not.toHaveBeenCalled()
    mock.write.mockImplementationOnce(() => show(prompt()))
      .mockImplementationOnce(() => show(prompt('Fix the tests')))
    const closed = await execute(await menuRequest({ key: 'escape', confirmed: seen ? undefined : true }), connected)
    expect(closed.menu).toBeUndefined()
    expect(await execute(send, connected)).toMatchObject({ note: 'Sent to pane' })
    expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b', '\x1b[200~Fix the tests\x1b[201~', '\r'])
  })

test('a half-drawn menu of the CLI keeps its keys back for a moment, a request never waits', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    await seePrompt()
    mock.view = undefined
    mock.menu = { view: 'menu', confirm: false }
    const { menu } = await currentPane()
    for (let i = 0; i < 2; i++) {
      mock.menu = undefined
      mock.held = { kind: 'dialog', view: 'half' }
      expect((await currentPane()).menu).toBeUndefined()
      await expect(execute(await menuRequest({ key: 'enter', menu: menu!.id, view: menu!.view }), connected)).rejects.toThrow('No key sent')
      mock.held = undefined
      mock.menu = { view: 'menu', confirm: false }
      expect((await currentPane()).menu).toEqual(menu)
      vi.advanceTimersByTime(1500) // the next redraw starts a new wait
    }
    mock.menu = undefined
    mock.held = { kind: 'dialog', view: 'half' }
    await currentPane()
    vi.advanceTimersByTime(1500)
    expect((await currentPane()).menu).toMatchObject({ held: 'dialog' })
    mock.held = undefined
    mock.menu = { view: 'menu', confirm: false }
    await currentPane()
    mock.menu = undefined
    mock.held = { kind: 'request', view: 'approval' }
    expect((await currentPane()).menu).toMatchObject({ held: 'request' })
    expect(mock.write).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

test('no Enter goes out once an approval is reported, even while the field with our text is still drawn', async () => {
  mock.state = 'working'
  const steer = { ...request, action: (await currentPane()).action }
  mock.write.mockImplementationOnce(() => { mock.requestedAt = Date.now() })
  await expect(execute(steer, connected)).rejects.toThrow('Enter was not sent. A menu opened')
  // The same between the readback and the last check.
  mock.requestedAt = undefined
  mock.write.mockReset()
  mock.aliveCheck.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
    mock.requestedAt = Date.now()
    return true
  })
  await expect(execute(steer, connected)).rejects.toThrow('Enter was not sent. A menu opened')
  expect(mock.write).toHaveBeenCalledTimes(1)
  // Nor through the text it left behind, until the field outlived the report.
  mock.requestedAt = undefined
  const { draft } = await currentPane()
  const finish = { ...request, text: undefined, op: 'draft.send' as const, draft: draft!.id }
  mock.requestedAt = Date.now()
  await expect(execute(finish, connected)).rejects.toThrow('Not sent. A menu')
  expect(mock.write).toHaveBeenCalledTimes(1)
  mock.requestedAt = Date.now() - BLOCKED_FIELD_MS
  await execute({ ...finish, draft: (await currentPane()).draft!.id }, connected)
  expect(mock.write).toHaveBeenLastCalledWith('secret', 'run1', '\r')
})

const VIEWER = ['› old prompt', '', '• old answer', '', '─── 100% ─', ' ↑/↓ to scroll   pgup/pgdn to page   home/end to jump',
  ' q to quit   esc to edit prev']
test('Codex\u2019s transcript view is no message field and closes with q', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    show(VIEWER, 6)
    await currentPane()
    vi.advanceTimersByTime(1500)
    const pane = await currentPane()
    expect(pane.draft).toBeUndefined()
    expect(pane.menu).toMatchObject({ held: 'other' })
    mock.write.mockImplementationOnce(() => show(['› ', '', '  ? for shortcuts']))
    await execute(await menuRequest({ key: 'escape', confirmed: true }), connected)
    expect(mock.write.mock.calls.map(call => call[2])).toEqual(['q'])
  } finally {
    vi.useRealTimers()
  }
})

test('a numbered message left in Codex stays ours and can be sent from the phone', async () => {
  const text = '1. Fix a\n2. Fix b'
  let link = true
  const field = ['› 1. Fix a', '  2. Fix b', '', '  my own status']
  show(['› ', '', '  my own status'])
  mock.write.mockImplementationOnce(() => { show(field, 1); link = false })
  await expect(execute({ ...request, text }, () => link)).rejects.toThrow('Enter was not sent')
  const { draft, menu } = await currentPane()
  expect(draft).toMatchObject({ own: true })
  expect(menu).toBeUndefined()
  await execute({ ...request, text: undefined, op: 'draft.send', draft: draft!.id }, connected)
  expect(mock.write).toHaveBeenLastCalledWith('secret', 'run1', '\r')
})

test('an answer that needs too long gives up before its lane does, without another key', async () => {
  const now = vi.spyOn(performance, 'now')
  try {
    mock.agent = 'claude-code'
    askClaude(1)
    const { action, generation } = await blockedRequest()
    mock.write.mockImplementationOnce(() => {
      askClaude(2)
      const later = performance.now() + 12_000
      now.mockImplementation(() => later)
    })
    await expect(execute({ ...request, generation, action, text: 'mine' }, connected)).rejects.toThrow('No text sent')
    expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[B'])
  } finally {
    now.mockRestore()
  }
})

test('sending or clearing left text waits for output that is not drawn yet, before every key', async () => {
  mock.draft = true
  const { draft } = await currentPane()
  const q = { ...request, text: undefined, draft: draft!.id, confirmed: true as const }
  const dialog = async () => { mock.held = { kind: 'dialog', view: 'offer, not drawn yet' } }
  for (const op of ['draft.send', 'draft.clear'] as const) {
    mock.held = undefined
    mock.drawn.mockImplementationOnce(dialog)
    await expect(execute({ ...q, op, draft: (await currentPane()).draft!.id }, connected)).rejects.toThrow('Not sent. A menu')
    expect(mock.write).not.toHaveBeenCalled()
  }
  // Between two keys of one clear.
  mock.held = undefined
  mock.drawn.mockResolvedValueOnce(undefined).mockImplementationOnce(dialog)
  await expect(execute({ ...q, op: 'draft.clear', draft: (await currentPane()).draft!.id }, connected)).rejects.toThrow('Could not clear')
  expect(mock.write).toHaveBeenCalledOnce()
})

test('a paste that a hidden window draws late still gets its Enter', async () => {
  show(['› Explain this codebase', '', '  my own status'])
  mock.write.mockImplementationOnce(() => {
    show(['', ''])
    setTimeout(() => show(['› hello', '', '  my own status']), 1500)
  })
  expect((await execute({ ...request, text: 'hello' }, connected)).note).toBe('Sent to pane')
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x1b[200~hello\x1b[201~', '\r'])
})

test.each([
  ['drawn late', /^Sent to pane$/], ['never drawn', /^Delivery uncertain/], ['really still there', /^Enter was not accepted/],
] as const)('text that still shows after Enter is judged by a current screen: %s', async (state, expected) => {
  const start = performance.now()
  const now = vi.spyOn(performance, 'now')
  mock.stuck = true
  mock.write.mockResolvedValueOnce(undefined).mockImplementationOnce(() => {
    let passed = 0
    now.mockImplementation(() => start + (passed += 2000))
    if (state === 'drawn late') mock.drawn.mockImplementationOnce(async () => { mock.stuck = false })
    if (state === 'never drawn') mock.drawn.mockRejectedValueOnce(Error('no terminal'))
  })
  try {
    const result = await execute({ ...request, text: 'hello' }, connected).then(r => r.note, (e: Error) => e.message)
    expect(result).toMatch(expected)
    expect(mock.write).toHaveBeenCalledTimes(2)
  } finally {
    now.mockRestore()
  }
})

test('a message types nothing and presses no Enter once its time is over', async () => {
  const start = performance.now()
  const now = vi.spyOn(performance, 'now')
  const late = (ms: number) => { now.mockImplementation(() => start + ms) }
  try {
    mock.aliveCheck.mockImplementationOnce(async () => { late(13_000); return true })
    await expect(execute({ ...request, text: 'hello' }, connected)).rejects.toThrow('Not sent. The PC took too long')
    expect(mock.write).not.toHaveBeenCalled()
    late(0)
    mock.aliveCheck.mockResolvedValueOnce(true).mockImplementationOnce(async () => { late(21_000); return true })
    await expect(execute({ ...request, text: 'hello' }, connected)).rejects.toThrow('Enter was not sent')
    expect(mock.write).toHaveBeenCalledOnce()
  } finally {
    now.mockRestore()
  }
})

test('numbered text in Codex that could be a list can be cleared, never sent', async () => {
  show(['› 1. Fix a', '  2. Fix b', '', '  my own status'], 1)
  const { draft } = await currentPane()
  expect(draft).toEqual({ id: expect.any(String), list: true })
  const q = { ...request, text: undefined, draft: draft!.id, confirmed: true as const }
  await expect(execute({ ...q, op: 'draft.send' }, connected)).rejects.toThrow('Not sent. A menu')
  expect(mock.write).not.toHaveBeenCalled()
  mock.write.mockImplementationOnce(() => show(['› 1. Fix a', '', '  my own status']))
    .mockImplementationOnce(() => show(['› ', '', '  my own status']))
  await execute({ ...q, op: 'draft.clear' }, connected)
  expect(mock.write.mock.calls.map(call => call[2])).toEqual(['\x15', '\x15'])
})

test.each(['agent.answer', 'agent.interrupt'] as const)('a failed write of %s is never called unsent', async op => {
  if (op === 'agent.answer') mock.question = 'Option A'
  else mock.state = 'working'
  mock.write.mockRejectedValueOnce(Error('private ipc'))
  const q = { ...request, op, action: (await currentPane()).action, text: op === 'agent.answer' ? 'Option A' : undefined }
  await expect(execute(q, connected)).rejects.toThrow('Delivery uncertain')
})

test('a pane that changes while files are saved is named as the reason, and a broken clear is not called unsent', async () => {
  const { handle } = await execute(uploadRequest(), connected)
  let link = true
  phone.save.mockImplementationOnce(async () => { link = false; return 'C:/tmp/file.png' })
  await expect(execute({ ...request, attachments: [handle!] }, () => link)).rejects.toThrow('The pane changed or was closed')
  mock.draft = true
  const { draft } = await currentPane()
  mock.write.mockImplementationOnce(() => { mock.held = { kind: 'dialog', view: 'offer' } })
  await expect(execute({
    ...request, text: undefined, op: 'draft.clear', draft: draft!.id, confirmed: true,
  }, connected)).rejects.toThrow('Could not clear')
})

test('an agent without a status is only called starting for a while', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    mock.generation = 'fresh'
    mock.state = 'unknown'
    expect(await currentPane()).toMatchObject({ phase: 'starting' })
    vi.advanceTimersByTime(15_000)
    expect((await currentPane()).phase).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})

test.each(['look at @src/a.ts', 'look at @"my dir/a.ts"', '@"my dir'])('a trailing reference %s gets a space, so no completion list takes Enter', async text => {
  await execute({ ...request, text }, connected)
  expect(mock.write.mock.calls[0][2]).toBe('\x1b[200~' + text + ' \x1b[201~')
})

test('a second question in the same blocked interval can be answered too', async () => {
  mock.question = 'First?'
  mock.questions = 1
  const q = { ...request, op: 'agent.answer' as const, action: (await currentPane()).action, text: mock.question }
  await execute(q, connected)
  expect((await currentPane()).question).toBeUndefined()
  mock.question = 'Second?'
  mock.questions = 2
  const next = await currentPane()
  expect(next.question).toBe('Second?')
  await execute({ ...q, text: next.question!, action: next.action }, connected)
  expect(mock.write).toHaveBeenCalledTimes(2)
})

test('interrupt uses Esc when Ctrl+C would only clear a draft', async () => {
  mock.state = 'working'
  mock.draft = true
  typing.getState().noteInput('secret', 'a')
  const q = { ...request, op: 'agent.interrupt' as const, text: undefined, action: (await currentPane()).action }
  await execute(q, connected)
  expect(mock.write).toHaveBeenLastCalledWith('secret', 'run1', '\x1b')
})

test('consent expires on an identical next request or a controller reconnect', async () => {
  await seePrompt()
  mock.held = { kind: 'request', view: 'Allow?' }
  for (const change of [() => { mock.questions++ }, () => { mock.requestedAt = Date.now() }, () => clearPeerCatalogs()]) {
    const normal = await menuRequest({ key: 'enter', confirmed: true })
    const manual = await manualKey()
    expect(normal.menu).toBeTruthy()
    expect(manual.view).toBeTruthy()
    change()
    await expect(execute(normal, connected)).rejects.toThrow()
    await expect(execute(manual, connected)).rejects.toThrow()
  }
  expect(mock.write).not.toHaveBeenCalled()
})

test('menu choices about permissions need separate consent, and desktop input revokes the menu', async () => {
  await seePrompt()
  mock.menu = { view: 'permissions', confirm: true }
  for (const input of [{ key: 'enter' }, { key: 'space' }, { key: 'right' }, { text: '3' }])
    await expect(execute(await menuRequest(input), () => true)).rejects.toThrow('selection changed')
  await execute(await menuRequest({ key: 'down' }), () => true)
  expect((await currentPane()).menu).toMatchObject({ confirm: true })
  const request = await menuRequest({ key: 'enter', confirmed: true })
  typing.setState({ inputRev: { secret: 77 } })
  expect((await currentPane()).menu?.id).not.toBe(request.menu)
  await expect(execute(request, () => true)).rejects.toThrow('No key sent')
  mock.composing = true
  await expect(execute(await menuRequest({ key: 'down' }), () => true)).rejects.toThrow('composing')
  mock.composing = false
  await execute(await menuRequest({ key: 'enter', confirmed: true }), () => true)
  expect(mock.write).toHaveBeenCalledTimes(2)
  // A choice can replace the session. The key still arrived.
  mock.write.mockImplementation(async () => { mock.generation = 'run2' })
  expect(await execute(await menuRequest({ key: 'enter', confirmed: true }), () => true)).toEqual({ id: 'k' })
  mock.generation = 'run1'
  mock.menu = undefined
  await seePrompt()
  mock.menu = { view: 'permissions', confirm: true }
  mock.write.mockRejectedValue(Error('private ipc'))
  await expect(execute(await menuRequest({ key: 'down' }), () => true)).rejects.toThrow('uncertain')
  await expect(execute({ ...request, op: 'prompt.send' }, () => true)).rejects.toThrow()
})

test('command lists come from the CLI in the background and survive a failed refresh', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    mock.held = { kind: 'other', view: 'starting' }
    publish('unknown')
    publish('idle')
    const request = { ...(await menuRequest({})), op: 'command.list' as const, menu: undefined, view: undefined }
    const list = () => execute(request, () => true)
    // Never start a CLI in a folder before this pane got to its prompt.
    expect(await list()).toMatchObject({ catalog: null })
    expect(mock.commands).not.toHaveBeenCalled()
    mock.held = undefined
    await seePrompt()
    const catalog = { commands: [{ command: '/mine', hint: 'Mine' }], models: [] }
    let answer = (_: unknown) => {}
    mock.commands.mockImplementation(() => new Promise(resolve => { answer = resolve }))
    expect(await list()).toMatchObject({ loading: true })
    expect(await list()).toMatchObject({ loading: true })
    expect(mock.commands).toHaveBeenCalledTimes(1)
    expect(mock.commands).toHaveBeenCalledWith(
      { terminalId: 'secret', spawnId: 'run1', expectedCwd: 'private path' }, 'codex', 'private')
    answer(catalog)
    await new Promise(resolve => setTimeout(resolve))
    expect(await list()).toMatchObject({ catalog })
    vi.setSystemTime(Date.now() + 200_000)
    mock.commands.mockRejectedValue(Error('private failure'))
    expect(await list()).toMatchObject({ catalog })
    await new Promise(resolve => setTimeout(resolve))
    expect(await list()).toMatchObject({ catalog })
    expect(mock.commands).toHaveBeenCalledTimes(2)
    mock.account = 'other'
    mock.commands.mockResolvedValue(null)
    await seePrompt()
    const other = { ...request, generation: await generation() }
    await execute(other, () => true)
    await new Promise(resolve => setTimeout(resolve))
    expect(await execute(other, () => true)).toMatchObject({ catalog: null })
  } finally {
    vi.useRealTimers()
  }
})

test.each(['high', undefined])('Claude transcript advances past a frozen footer with effort %s', async effort => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    mock.agent = 'claude-code'
    const { layout } = snapshot()
    if (layout.type !== 'leaf') throw Error()
    layout.sessionId = 'boot'
    mock.model = { name: 'Opus 5.6', effort }
    const observe = async (model: string, level: string | null) => {
      mock.transcript.mockResolvedValue({ model, effort: level })
      vi.setSystemTime(Date.now() + 11_000)
      await currentPane()
      await new Promise(resolve => setTimeout(resolve))
      return (await currentPane()).model
    }
    expect(await observe('claude-opus-5-6', 'high')).toEqual({ name: 'Opus 5.6', effort: 'high' })
    expect(await observe('claude-opus-5-6', null)).toEqual({ name: 'Opus 5.6' })
    expect(await observe('Sonnet 5.6', null)).toEqual({ name: 'Sonnet 5.6' })
    mock.model = { name: 'Opus 5.6' }
    expect(await observe('Sonnet 5.6', null)).toEqual({ name: 'Sonnet 5.6' })
    mock.model = { name: 'Opus 5.6', effort: 'low' }
    expect(await observe('Sonnet 5.6', null)).toEqual({ name: 'Sonnet 5.6' })
    expect(await observe('Sonnet 5.5', null)).toEqual({ name: 'Sonnet 5.5' })
    expect(await observe('claude-sonnet-5-5', 'high')).toEqual({ name: 'Sonnet 5.5', effort: 'high' })
    mock.model = undefined
    expect(await observe('claude-sonnet-5-5', 'low')).toEqual({ name: 'Sonnet 5.5', effort: 'low' })
  } finally {
    vi.useRealTimers()
  }
})

test('a late Claude transcript cannot undo a newer footer on this or the next poll', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    mock.agent = 'claude-code'
    const { layout } = snapshot()
    if (layout.type !== 'leaf') throw Error()
    layout.sessionId = 'boot'
    const stale = { model: 'claude-opus-5-6', effort: 'high' }
    let resolveRead!: (value: typeof stale) => void
    const pending = new Promise<typeof stale>(resolve => { resolveRead = resolve })
    mock.transcript.mockResolvedValue(stale).mockReturnValueOnce(pending)
    mock.model = { name: 'Opus 5.6', effort: 'high' }
    await currentPane()
    mock.model = { name: 'Sonnet 5.5', effort: 'low' }
    expect((await currentPane()).model).toEqual(mock.model)
    resolveRead(stale)
    await new Promise(resolve => setTimeout(resolve))
    vi.setSystemTime(Date.now() + 11_000)
    await currentPane()
    await new Promise(resolve => setTimeout(resolve))
    expect((await currentPane()).model).toEqual(mock.model)
  } finally {
    vi.useRealTimers()
  }
})

test('watched Codex keeps clipped effort and follows the next turn with its footer hidden', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const { id, layout } = snapshot()
    if (layout.type !== 'leaf') throw Error()
    layout.sessionId = 'session'
    const list = { id: 'list', op: 'workspace.list' as const }
    const tick = async () => {
      vi.setSystemTime(Date.now() + 1000)
      const result = await execute(list, connected, undefined, { ...list, workspaceId: id, paneId: layout.id })
      await new Promise(resolve => setTimeout(resolve))
      return result.workspaces!.find(w => w.id === id)!.panes[0].model
    }
    mock.model = { name: 'gpt-test', effort: 'low' }
    mock.transcript.mockResolvedValueOnce({ model: 'gpt-test', effort: 'low' })
    expect((await tick())?.effort).toBe('low')
    mock.model = { name: 'gpt-test' }
    expect((await tick())?.effort).toBe('low')
    mock.model = undefined
    mock.transcript.mockResolvedValueOnce({ model: 'gpt-test', effort: 'high' })
    await tick()
    expect((await tick())?.effort).toBe('high')
  } finally {
    vi.useRealTimers()
  }
})

test('watched header follows agent changes and effort on the next inventory', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    mock.agent = 'claude-code'
    const { id, layout } = snapshot()
    if (layout.type !== 'leaf') throw Error()
    layout.sessionId = 'session'
    const list = { id: 'list', op: 'workspace.list' as const }
    const watch = { ...list, workspaceId: id, paneId: layout.id }
    const tick = async () => {
      const result = await execute(list, connected, undefined, watch)
      await new Promise(resolve => setTimeout(resolve))
      return result.workspaces!.find(w => w.id === id)!.panes[0]
    }
    mock.transcript.mockImplementation(async (...args: unknown[]) => {
      const previous = args[3]
      expect(args[4]).toBe(true)
      const observe = args[5] as (header: object) => void
      observe({ version: 'v1', dirty: !!previous })
      return { model: 'claude-opus-5-6', effort: previous ? 'high' : 'low' }
    })
    await tick()
    vi.setSystemTime(Date.now() + 1000)
    expect((await tick()).model?.effort).toBe('low')
    const next = await tick()
    expect(next.model?.effort).toBe('high')
    expect(next.agentRevision).toBe(1)
    expect(mock.transcript).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

test('model follows the status line first, then a changed transcript, and is never guessed', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    mock.agent = 'claude-code'
    const { layout } = snapshot()
    if (layout.type !== 'leaf') throw Error()
    layout.sessionId = 'session'
    const model = async () => {
      vi.setSystemTime(Date.now() + 11_000)
      await currentPane()
      await new Promise(resolve => setTimeout(resolve))
      return (await currentPane()).model
    }
    expect(await model()).toBeUndefined()
    mock.transcript.mockResolvedValue({ model: 'claude-opus-5-6', effort: 'high' })
    expect(await model()).toEqual({ name: 'Opus 5.6', effort: 'high' })
    mock.model = { name: 'Sonnet 5.6', effort: 'low' }
    expect(await model()).toEqual({ name: 'Sonnet 5.6', effort: 'low' })
    // A menu hides the status line. The old transcript entry is no news.
    mock.model = undefined
    expect(await model()).toEqual({ name: 'Sonnet 5.6', effort: 'low' })
    expect(await model()).toEqual({ name: 'Sonnet 5.6', effort: 'low' })
    mock.transcript.mockResolvedValue({ model: 'claude-haiku-5-5-20261001', effort: null })
    expect(await model()).toEqual({ name: 'Haiku 5.5' })
    mock.transcript.mockResolvedValue({ model: null, effort: null })
    expect(await model()).toBeUndefined()
    mock.model = { name: 'Opus 5.6' }
    expect(await model()).toEqual({ name: 'Opus 5.6' })
  } finally {
    vi.useRealTimers()
  }
})

test.each(['draft.send', 'draft.clear'] as const)('a scrolled draft surviving restart allows %s from Remote', async op => {
  mock.agent = 'claude-code'
  show(['─── ↑ 15 more ─────', '  with some words.', '  Checking the message', '──────────────────', '  ⏵⏵ auto mode on'], 2)
  const { generation, draft } = await currentPane()
  expect(draft).toEqual({ id: expect.any(String) })
  const q = { ...request, generation, text: undefined, op, draft: draft!.id }
  await expect(execute(q, connected)).rejects.toThrow()
  expect(mock.write).not.toHaveBeenCalled()
  mock.write.mockImplementationOnce(() => show(['─────────', '❯ ', '─────────', '? for shortcuts'], 1))
  await execute({ ...q, confirmed: true }, connected)
  expect(mock.write.mock.calls.map(call => call[2])).toEqual([op === 'draft.send' ? '\r' : '\x15'])
  expect((await currentPane()).draft).toBeUndefined()
})

describe('a message is never blocked for good', () => {
  const screen = (text = 'drawn by a newer CLI') => show(['some output', '┃ ' + text + ' ┃', 'my status'])
  const field = (text = '') => show(['─────────', '❯ ' + text, '─────────', '? for shortcuts'], 1)
  const written = () => mock.write.mock.calls.map(call => call[2])
  const text = 'Go on please'
  const pasted = '\x1b[200~' + text + '\x1b[201~'
  async function offered(ms = 1500) {
    for (let i = 0; i < 2; i++) {
      await currentPane()
      vi.advanceTimersByTime(ms)
    }
    return (await currentPane()).anyway
  }
  async function anyway(change: Record<string, unknown> = {}) {
    const pane = await currentPane()
    const own = pane.anyway?.own
    return execute({
      ...request, generation: pane.generation, op: own ? 'draft.send' : 'prompt.send', text: own ? undefined : text,
      anyway: pane.anyway?.id, confirmed: true, ...change,
    }, connected)
  }
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] })
    vi.mocked(sleep).mockImplementation(async ms => { vi.advanceTimersByTime(ms) })
    mock.agent = 'claude-code'
    mock.generation = 'anyway ' + expect.getState().currentTestName
    clearPeerCatalogs()
    screen()
  })
  afterEach(async () => {
    vi.useRealTimers()
    const { sleep: real } = await vi.importActual<typeof import('./clock')>('./clock')
    vi.mocked(sleep).mockImplementation(real)
  })

  test('sends into a screen it cannot read after a confirmation, and names no menu', async () => {
    await expect(anyway()).rejects.toThrow('stale target')
    expect(await offered(700)).toBeUndefined()
    expect(await offered()).toEqual({ pinned: true, id: expect.any(String) })
    await expect(anyway({ anyway: undefined, confirmed: undefined })).rejects.toThrow('Not sent. The PC cannot read the message field')
    await expect(anyway({ confirmed: undefined })).rejects.toThrow('selection changed')
    await expect(anyway({ anyway: 'other' })).rejects.toThrow('selection changed')
    expect(mock.write).not.toHaveBeenCalled()
    mock.write.mockImplementationOnce(() => screen('other look')).mockImplementationOnce(() => field())
    expect(await anyway()).toMatchObject({ note: 'Sent to pane' })
    expect(written()).toEqual([pasted, '\r'])
    expect((await currentPane()).anyway).toBeUndefined()
  })

  test('only presses Enter when its own text may be there already, and never pastes it twice', async () => {
    mock.stuck = true
    field()
    mock.write.mockImplementationOnce(() => screen(text))
    await expect(execute({ ...request, generation: await generation(), text }, connected))
      .rejects.toThrow('Enter was not sent. The PC cannot read the message field')
    expect(await offered()).toEqual({ pinned: true, id: expect.any(String), own: true })
    await expect(anyway({ op: 'prompt.send', text })).rejects.toThrow('selection changed')
    await expect(anyway()).rejects.toThrow('Delivery uncertain. The PC cannot read')
    // Still unreadable. The same text only gets another Enter.
    expect(await offered()).toEqual({ pinned: true, id: expect.any(String) })
    await expect(anyway()).rejects.toThrow('Delivery uncertain')
    expect(written()).toEqual([pasted, '\r', '\r'])
    await offered()
    await expect(anyway({ text: 'Another one' })).rejects.toThrow('Delivery uncertain')
    expect(written().slice(3)).toEqual(['\x1b[200~Another one\x1b[201~', '\r'])
  })

  test('a CLI queue after a forced paste vetoes Enter even with a confirmed fallback', async () => {
    await offered()
    mock.write.mockImplementationOnce(() => queuedScreen(mock.agent))
    await expect(anyway()).rejects.toThrow('Delivery uncertain')
    expect(written()).toEqual([pasted])
    expect((await currentPane()).anyway).toBeUndefined()
  })

  test('a CLI queue invalidates a fallback before the paste', async () => {
    await offered()
    mock.drawn.mockImplementationOnce(async () => queuedScreen(mock.agent))
    await expect(anyway()).rejects.toThrow('selection changed')
    expect(written()).toEqual([])
  })

  test('never types into an approval, a menu or one that opens after the paste', async () => {
    await offered()
    const { anyway: old, generation } = await currentPane()
    const send = { ...request, generation, text, anyway: old!.id, confirmed: true }
    mock.requested = true
    mock.requestedAt = Date.now()
    await expect(execute(send, connected)).rejects.toThrow('selection changed')
    expect((await currentPane()).anyway).toBeUndefined()
    mock.requested = false
    mock.requestedAt = undefined
    show(SETUP)
    expect(await offered(9000)).toBeUndefined()
    expect(mock.write).not.toHaveBeenCalled()
    screen()
    await offered()
    mock.write.mockImplementationOnce(() => show(SETUP))
    await expect(anyway()).rejects.toThrow('Enter was not sent. A menu opened')
    expect(written()).toEqual([pasted])
  })

  test('repeated Esc cannot authorize a still-visible menu or pending approval', async () => {
    show(SETUP)
    for (const requested of [false, false, true]) {
      mock.requested = requested
      mock.requestedAt = requested ? Date.now() : undefined
      await execute(await menuRequest({ key: 'escape', confirmed: true }), connected)
      expect(await offered(9000)).toBeUndefined()
    }
  })

  test('a confirmation preview is read-only and bound to the exact offer and generation', async () => {
    const offer = (await offered())!
    const preview = { ...request, op: 'pane.read' as const, generation: await generation(),
      text: undefined, manual: true as const, anyway: offer.id }
    const result = await execute(preview, connected)
    expect(result.output).toBe(mock.screen())
    expect(result.manualView).toBeUndefined()
    await expect(execute({ ...preview, manual: undefined }, connected)).rejects.toThrow()
    await expect(execute({ ...preview, generation: 'previous' }, connected)).rejects.toThrow()
    mock.screen.mockReturnValue('different')
    await expect(execute(preview, connected)).rejects.toThrow()
    expect(written()).toEqual([])
  })

  test('a working timer above a known empty composer can tick without moving the confirmation', async () => {
    mock.agent = 'codex'
    const draw = (seconds: number) => {
      const rows = [(seconds % 2 ? '⠋' : '⠙') + ' Working (' + seconds + 's · esc to interrupt)', '› Explain this codebase', '', '? for shortcuts']
      show(rows, 1)
      mock.screen.mockReturnValue(rows.join('\n'))
    }
    draw(21)
    mock.bracketed = false
    await expect(execute({ ...request, generation: await generation(), text }, connected)).rejects.toThrow('safe paste')
    const before = (await currentPane()).anyway
    expect(before).toBeDefined()
    draw(22)
    expect((await currentPane()).anyway?.id).toBe(before?.id)
    mock.screen.mockReturnValue('different')
    expect((await currentPane()).anyway?.id).not.toBe(before?.id)
  })

  test('a new local input revision with identical screen text revokes confirmation', async () => {
    const offer = (await offered())!
    typing.getState().noteInput('secret', 'x')
    await expect(anyway({ anyway: offer.id })).rejects.toThrow('selection changed')
    expect(written()).toEqual([])
  })

  test.each(['keyboard', 'dictation'])('an edited suffix cannot inherit phone ownership after %s', async source => {
    mock.stuck = true
    field()
    mock.write.mockImplementationOnce(() => screen(text))
    await expect(execute({ ...request, generation: await generation(), text }, connected)).rejects.toThrow()
    expect((await offered())?.own).toBe(true)
    if (source === 'keyboard') typing.getState().noteInput('secret', '\x7f')
    else typing.getState().markDraft('secret', Date.now())
    field('please')
    expect((await currentPane()).draft).toBeUndefined()
    vi.advanceTimersByTime(4000)
    const pane = await currentPane()
    expect(pane.draft).toBeDefined()
    expect(pane.draft?.own).toBeUndefined()
    expect(pane.anyway).toBeUndefined()
    expect(written()).toEqual([pasted])
  })

  test('a changed readable PC draft is never offered as a retry of the previous paste', async () => {
    mock.stuck = true
    field()
    mock.write.mockImplementationOnce(() => screen(text))
    await expect(execute({ ...request, generation: await generation(), text }, connected)).rejects.toThrow()
    const old = (await offered())!
    field('Different PC text')
    const pane = await currentPane()
    expect(pane.draft).toBeDefined()
    expect(pane.draft?.own).toBeUndefined()
    expect(pane.anyway).toBeUndefined()
    await expect(anyway({ op: 'draft.send', anyway: old.id })).rejects.toThrow()
    expect(written()).toEqual([pasted])
  })

  test('refuses a changed view or a failed redraw before writing', async () => {
    await offered()
    mock.drawn.mockImplementationOnce(async () => { mock.screen.mockReturnValue('different') })
    await expect(anyway()).rejects.toThrow('selection changed')
    await offered()
    mock.drawn.mockRejectedValueOnce(new Error('no draw'))
    await expect(anyway()).rejects.toThrow('could not verify')
    expect(mock.write).not.toHaveBeenCalled()
  })

  test.each([
    ['text on the PC', () => field('typed on the PC'), 'unsent text'],
    ['somebody typing', () => typing.getState().noteInput('secret', 'x'), 'typing on the PC'],
    ['a composition', () => { mock.composing = true }, 'composing'],
    ['no safe paste', () => { mock.bracketed = false }, 'safe paste'],
  ])('gets past %s', async (_, block, error) => {
    field()
    block()
    const send = { ...request, generation: await generation(), text: 'One\ntwo' }
    expect((await currentPane()).anyway).toBeUndefined()
    await expect(execute(send, connected)).rejects.toThrow(error)
    expect((await currentPane()).anyway).toEqual({ pinned: true, id: expect.any(String), refused: true })
    mock.write.mockImplementationOnce(() => {}).mockImplementationOnce(() => field())
    await anyway({ text: send.text })
    expect(written()).toEqual([mock.bracketed ? '\x1b[200~One\rtwo\x1b[201~' : 'One two', '\r'])
    mock.composing = false
    mock.bracketed = true
    expect((await currentPane()).anyway).toBeUndefined()
  })

  test('never types into the shell behind an agent that is gone', async () => {
    await offered()
    mock.aliveCheck.mockResolvedValue(false)
    await expect(anyway()).rejects.toThrow('start a new session')
    expect(mock.write).not.toHaveBeenCalled()
  })

  test('a delivery that never returns frees the pane', async () => {
    field()
    const send = { ...request, generation: await generation(), text }
    let hanging = true
    mock.write.mockImplementationOnce(() => new Promise(() => {}))
    void execute(send, () => hanging)
    await vi.waitFor(() => expect(mock.write).toHaveBeenCalledTimes(1))
    await expect(execute(send, connected)).rejects.toThrow('Another delivery')
    hanging = false
    vi.advanceTimersByTime(35_000)
    mock.write.mockImplementationOnce(() => field(text)).mockImplementationOnce(() => field())
    await execute(send, connected)
    expect(written()).toEqual([pasted, pasted, '\r'])
  })
})

const poolOf = (members: (string | null)[], id = 'private-pool', name = 'Rotation'): AccountPool =>
  ({ id, name, provider: 'claude-code', members, threshold: 90, whenExhausted: 'resume' })
async function pooled(pools: AccountPool[], poolId?: string) {
  mock.agent = 'claude-code'
  mock.account = 'private-id'
  mock.session = 'conversation'
  const w = snapshot()
  if (w.layout.type !== 'leaf') throw Error('expected single pane')
  w.layout.poolId = poolId
  mock.workspaces = [w]
  const remove = vi.fn(async () => {})
  const save = vi.fn(async () => pools[0])
  const setBlock = vi.fn(async () => {})
  useAgentAccountsStore.setState({ accounts: [
    { id: 'private-id', name: 'Work', agentId: 'claude-code', configDir: 'private-dir' },
    { id: 'second-id', name: 'Second', agentId: 'claude-code', configDir: 'second-dir' },
    { id: 'codex-id', name: 'Other', agentId: 'codex', configDir: 'codex-dir' },
  ] })
  useAccountPoolStore.setState({ pools, save, remove, setBlock })
  async function view() {
    const data = await execute({ id: 'list', op: 'workspace.list' }, connected)
    const pane = data.workspaces![0].panes[0]
    const { pools, accounts } = data.launch!.find(row => row.agent === 'claude-code')!
    const base = { id: 'pick', workspaceId: w.id, paneId: pane.id, generation: pane.generation, action: pane.action,
      agent: 'claude-code', accountRevision: pane.account!.revision }
    return { pane, catalog: pools!, accounts, base, data }
  }
  return { view, save, remove, setBlock }
}
afterEach(() => {
  usePolicyStore.setState(usePolicyStore.getInitialState())
  usePoolRotationStore.setState({ byId: {} })
})

test('account pools reach the phone as handles, without ids, and only for Claude Code', async () => {
  const { view } = await pooled([poolOf(['private-id', null])], 'private-pool')
  const { pane, catalog, accounts, data } = await view()
  expect(catalog.pools).toMatchObject([{ name: 'Rotation', threshold: 90, weeklyThreshold: 95, whenExhausted: 'resume',
    members: [{ account: accounts[1].id }, { account: accounts[0].id }] }])
  expect(pane.account).toMatchObject({ pooled: true, pool: catalog.pools[0].id })
  expect(data.launch!.find(row => row.agent === 'codex')).not.toHaveProperty('pools')
  expect(JSON.stringify(data)).not.toMatch(/private-pool|private-id|second-id/)
  const before = catalog.pools[0]
  useAccountPoolStore.setState({ pools: [{ ...poolOf(['private-id', null]), weeklyThreshold: 80 }] })
  const [after] = (await view()).catalog.pools
  expect(after.id).toBe(before.id)
  expect(after.revision).not.toBe(before.revision)
  clearPeerCatalogs({ keepSavedChats: true })
  expect((await view()).catalog.pools[0]).toMatchObject({ id: after.id, revision: after.revision })
  clearPeerCatalogs()
  expect((await view()).catalog.pools[0].id).not.toBe(before.id)
})

test('a pane joins a pool that has its account without a restart, and leaves it again', async () => {
  const { view } = await pooled([poolOf(['private-id', 'second-id'])])
  const { catalog: { pools: [pool] }, base, accounts } = await view()
  const join = { ...base, op: 'pool.join' as const, pool: pool.id, poolRevision: pool.revision }
  for (const extra of [{ poolRevision: 'old' }, { poolRevision: undefined }, { pool: 'private-pool' }, { agent: 'codex' },
    { accountRevision: 'old' }, { account: accounts[0].id }, { rotate: 'pause' as const }, { members: [] }, { text: 'x' }])
    await expect(execute({ ...join, ...extra }, connected)).rejects.toThrow()
  await expect(execute({ ...base, op: 'pool.leave' }, connected)).rejects.toThrow()
  expect(mock.pool).not.toHaveBeenCalled()
  await execute(join, connected)
  expect(mock.pool).toHaveBeenCalledWith('pane', 'private-pool')
  expect(mock.switch).not.toHaveBeenCalled()

  const inside = await pooled([poolOf(['private-id', 'second-id'])], 'private-pool')
  await execute({ ...(await inside.view()).base, op: 'pool.leave' }, connected)
  expect(mock.pool).toHaveBeenLastCalledWith('pane', undefined)
})

test('joining a pool of other accounts switches through the guarded scheduler', async () => {
  const { view } = await pooled([poolOf(['second-id'])])
  mock.pool.mockReturnValue({ joined: true, switchTo: { accountId: 'second-id' } })
  const { catalog: { pools: [pool] }, base } = await view()
  await execute({ ...base, op: 'pool.join', pool: pool.id, poolRevision: pool.revision }, connected)
  expect(mock.inspect).toHaveBeenCalledTimes(2)
  expect(mock.switch).toHaveBeenCalledWith('secret', 'second-id', {
    authorized: expect.any(Function), profiles: { from: 'private-dir', to: 'second-dir' },
  }, 'private-pool')
  const { authorized } = mock.switch.mock.calls[0][2]
  const [w] = mock.workspaces!
  if (w.layout.type === 'leaf') w.layout.poolId = 'private-pool'
  expect(authorized()).toBe(true)
  // The pool keeps moving the pane when the phone is gone.
  clearPeerCatalogs({ keepSavedChats: true })
  expect(authorized()).toBe(true)
  // An unrelated rename keeps the join. Losing the target or the policy ends it.
  const { accounts: profiles } = useAgentAccountsStore.getState()
  useAgentAccountsStore.setState({ accounts: profiles.map(a => ({ ...a, name: a.name + ' new' })) })
  expect(authorized()).toBe(true)
  useAgentAccountsStore.setState({ accounts: profiles.filter(a => a.id !== 'second-id') })
  expect(authorized()).toBe(false)
  useAgentAccountsStore.setState({ accounts: profiles })
  useAccountPoolStore.setState({ pools: [poolOf([null])] })
  expect(authorized()).toBe(false)
  useAccountPoolStore.setState({ pools: [poolOf(['second-id'])] })
  usePolicyStore.setState(s => ({ policy: { ...s.policy, disableAccountPool: true } }))
  expect(authorized()).toBe(false)
  usePolicyStore.setState(usePolicyStore.getInitialState())
  expect(authorized()).toBe(true)
  if (w.layout.type === 'leaf') w.layout.poolId = undefined
  expect(authorized()).toBe(false)
  if (w.layout.type === 'leaf') Object.assign(w.layout, { sessionId: undefined, resumeSessionId: undefined })
  mock.pool.mockClear()
  const fresh = await view()
  const reply = await execute({ ...fresh.base, op: 'pool.join', pool: pool.id, poolRevision: pool.revision }, connected)
  expect(reply.error).toMatch(/first message/)
  expect(mock.pool).not.toHaveBeenCalled()
})

test('member keys follow an account through renames and reconnects, not to another phone', async () => {
  const { view } = await pooled([poolOf(['private-id'])])
  const keys = async () => {
    const { catalog, accounts } = await view()
    return Object.fromEntries(accounts.map(a => [a.name, catalog.keys![a.id]]))
  }
  const before = await keys()
  useAgentAccountsStore.setState(s => ({ accounts: s.accounts.map(a =>
    ({ ...a, name: a.id === 'private-id' ? 'Old' : a.id === 'second-id' ? 'Work' : a.name })) }))
  clearPeerCatalogs({ keepSavedChats: true })
  const after = await keys()
  expect([after.Old, after.Work]).toEqual([before.Work, before.Second])
  clearPeerCatalogs()
  expect((await keys()).Old).not.toBe(after.Old)
})

test('a join stops if usage picks another account than the inspected one', async () => {
  const { view } = await pooled([poolOf(['second-id', null])])
  const { catalog: { pools: [pool] }, base } = await view()
  mock.aliveCheck.mockImplementationOnce(async () => {
    useAccountPoolStore.setState({ blocks: { 'second-id': Date.now() + 3600000 } })
    return true
  })
  await expect(execute({ ...base, op: 'pool.join', pool: pool.id, poolRevision: pool.revision }, connected)).rejects.toThrow()
  expect(mock.pool).not.toHaveBeenCalled()
})

test('a pool that changes during the check is not joined', async () => {
  const { view } = await pooled([poolOf(['second-id'])])
  const { catalog: { pools: [pool] }, base } = await view()
  mock.aliveCheck.mockImplementationOnce(async () => {
    useAccountPoolStore.setState({ pools: [poolOf(['second-id', null])] })
    return true
  })
  await expect(execute({ ...base, op: 'pool.join', pool: pool.id, poolRevision: pool.revision }, connected)).rejects.toThrow()
  expect(mock.pool).not.toHaveBeenCalled()
})

test('the phone steers a rotation only as the PC would offer it', async () => {
  const { view } = await pooled([poolOf(['private-id', 'second-id'])], 'private-pool')
  const switchNow = vi.fn()
  const cancelWait = vi.fn()
  usePoolRotationStore.getState().setHandlers({ switchNow, cancelWait })
  usePoolRotationStore.getState().ensure('secret', 'private-pool', 'private-id')
  const reason = { window: 'seven-day' as const, pct: 96, threshold: 95, resetsAt: 1800000000 }
  usePoolRotationStore.getState().patch('secret', { reason, cycleKey: 'private-id|seven-day|1800000000' })
  const { pane, base, accounts } = await view()
  expect(pane.account?.rotation?.reason).toEqual(reason)
  expect(JSON.stringify(pane.account)).not.toContain('private-id')
  const second = accounts.find(a => a.name === 'Second')!.id
  expect(pane.account?.rotation).toMatchObject({ next: second, canSwitch: true, canSkip: true })
  const rotate = { ...base, op: 'pool.rotate' as const }
  for (const extra of [{}, { rotate: 'switch' as const }, { rotate: 'switch' as const, account: accounts[0].id },
    { rotate: 'resume' as const }, { rotate: 'cancel-wait' as const }, { rotate: 'pause' as const, account: second }])
    await expect(execute({ ...rotate, ...extra }, connected)).rejects.toThrow()
  await execute({ ...rotate, rotate: 'switch', account: second }, connected)
  expect(switchNow).toHaveBeenCalledWith('secret', 'second-id')
  await execute({ ...rotate, rotate: 'pause' }, connected)
  expect((await view()).pane.account?.rotation).toMatchObject({ paused: true, status: 'Paused' })
  await execute({ ...rotate, rotate: 'resume' }, connected)
  await execute({ ...rotate, rotate: 'skip', account: second }, connected)
  expect(usePoolRotationStore.getState().byId.secret.skipped).toEqual(['second-id'])
  expect((await view()).pane.account?.rotation?.noNext).toBe('Second skipped this cycle')
  usePoolRotationStore.getState().patch('secret', { phase: 'waiting-reset' })
  await execute({ ...rotate, rotate: 'cancel-wait' }, connected)
  expect(cancelWait).toHaveBeenCalledWith('secret')
})

test('pools are saved, unblocked and deleted only from the version the phone showed', async () => {
  const { view, save, remove, setBlock } = await pooled([poolOf(['private-id'])])
  const { catalog: { pools: [pool] }, accounts } = await view()
  const target = { id: 'edit', pool: pool.id, poolRevision: pool.revision }
  const edit = { ...target, op: 'pool.save' as const, name: 'Rotation', threshold: 75, weeklyThreshold: 88, whenExhausted: 'notify' as const,
    members: [accounts[2].id, accounts[0].id] }
  const codex = (await view()).data.launch!.find(row => row.agent === 'codex')!.accounts[1].id
  for (const extra of [{ members: ['second-id'] }, { members: [codex] }, { poolRevision: '0'.repeat(64) }])
    expect((await execute({ ...edit, ...extra }, connected)).error).toMatch(/changed on the PC/)
  for (const extra of [{ poolRevision: 'old' }, { poolRevision: undefined }, { pool: undefined },
    { members: undefined }, { name: undefined }, { workspaceId: 'one' }, { account: accounts[0].id }])
    await expect(execute({ ...edit, ...extra }, connected)).rejects.toThrow()
  const wrong: [Partial<typeof edit>, RegExp][] = [
    [{ weeklyThreshold: 100 }, /weekly threshold/], [{ weeklyThreshold: 75.5 }, /weekly threshold/],
    [{ threshold: 20 }, /threshold/], [{ members: [] }, /at least one/],
    [{ members: [accounts[0].id, accounts[0].id] }, /twice/], [{ name: 'C:\\secret' }, /at most 48 letters/],
  ]
  for (const [extra, message] of wrong) expect((await execute({ ...edit, ...extra }, connected)).error).toMatch(message)
  expect(save).not.toHaveBeenCalled()
  save.mockImplementationOnce(async () => {
    const next = { ...poolOf(['second-id', null]), threshold: 75, weeklyThreshold: 88 }
    useAccountPoolStore.setState({ pools: [next] })
    return next
  })
  // The answer already has the new version, so the next edit is not refused.
  const { launch } = await execute(edit, connected)
  const [saved] = launch!.find(row => row.agent === 'claude-code')!.pools!.pools
  expect(saved).toMatchObject({ id: pool.id, threshold: 75, weeklyThreshold: 88 })
  expect(saved.revision).not.toBe(pool.revision)
  useAccountPoolStore.setState({ pools: [poolOf(['private-id'])] })
  Object.assign(target, { poolRevision: (await view()).catalog.pools[0].revision })
  expect(save).toHaveBeenCalledWith({ expected: poolOf(['private-id']), id: 'private-pool', name: 'Rotation', provider: 'claude-code',
    members: ['second-id', null], threshold: 75, weeklyThreshold: 88, whenExhausted: 'notify' })
  await expect(execute({ ...target, op: 'pool.unblock', account: accounts[2].id }, connected)).rejects.toThrow()
  await execute({ ...target, op: 'pool.unblock', account: accounts[1].id }, connected)
  expect(setBlock).toHaveBeenCalledWith('private-id', undefined)
  await expect(execute({ ...target, op: 'pool.delete' }, () => false)).rejects.toThrow()
  await execute({ ...target, op: 'pool.delete' }, connected)
  expect(remove).toHaveBeenCalledExactlyOnceWith('private-pool')
})

test('a legacy phone editing a pool preserves its weekly threshold', async () => {
  const { view, save } = await pooled([{ ...poolOf(['private-id']), weeklyThreshold: 72 }])
  const { catalog: { pools: [pool] }, accounts } = await view()
  await execute({ id: 'edit', op: 'pool.save', pool: pool.id, poolRevision: pool.revision, name: 'Renamed',
    threshold: 80, whenExhausted: 'resume', members: [accounts[1].id] }, connected)
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ threshold: 80, weeklyThreshold: 72 }))
})

test('the first pool needs the terms confirmation, and a policy lock hides and refuses pools', async () => {
  const { view, save } = await pooled([])
  const { catalog, accounts } = await view()
  expect(catalog).toEqual({ pools: [], keys: expect.any(Object), risk: true, separateThresholds: true })
  const create = { id: 'new', op: 'pool.save' as const, name: 'Night', threshold: 90, whenExhausted: 'resume' as const,
    members: [accounts[1].id] }
  await expect(execute(create, connected)).rejects.toThrow()
  await execute({ ...create, confirmed: true }, connected)
  expect(save).toHaveBeenCalledOnce()
  expect((await view()).catalog.risk).toBeUndefined()

  const locked = await pooled([poolOf(['private-id'])], 'private-pool')
  const { catalog: { pools: [pool] } } = await locked.view()
  usePolicyStore.setState(s => ({ policy: { ...s.policy, disableAccountPool: true } }))
  const now = await locked.view()
  expect(now.catalog).toEqual({ pools: [], locked: true })
  expect(now.pane.account?.pool).toBeUndefined()
  await expect(execute({ id: 'd', op: 'pool.delete', pool: pool.id, poolRevision: pool.revision }, connected)).rejects.toThrow()
  await execute({ ...now.base, op: 'pool.leave' }, connected)
  expect(mock.pool).toHaveBeenLastCalledWith('pane', undefined)
})

test('the phone shows the older retained window age and hides logged-out usage', async () => {
  const { view } = await pooled([poolOf(['private-id'])])
  const at = Date.now() - 100
  const key = 'claude-code:private-id'
  const original = useAgentAccountsStore.getState().statuses
  try {
    useAgentAccountsStore.setState({ statuses: { [key]: { state: 'connected' } } })
    useAccountUsageStore.setState({ byAccount: { [key]: {
      at, fiveHour: { pct: 32.5 }, sevenDay: { pct: 95, sampledAt: at - 600000 },
    } } })
    expect((await view()).accounts[1].usage).toEqual({ at: at - 600000, fiveHour: { pct: 32.5 }, sevenDay: { pct: 95 } })
    useAgentAccountsStore.setState({ statuses: { [key]: { state: 'loggedOut' } } })
    expect((await view()).accounts[1].usage).toBeUndefined()
  } finally {
    useAgentAccountsStore.setState({ statuses: original })
  }
})

test('a failed login recheck prevents Remote from opening the pooled workspace', async () => {
  const { view } = await pooled([poolOf(['second-id'])])
  const { catalog: { pools: [pool] }, base } = await view()
  const check = vi.mocked(useAccountPoolStore.getState().refreshPoolStatuses)
  check.mockRejectedValueOnce(new Error('unreadable'))
  await expect(execute({ id: 'new', op: 'workspace.create', agent: 'claude-code',
    workspaceId: base.workspaceId, pool: pool.id, poolRevision: pool.revision }, connected)).rejects.toThrow()
  expect(check).toHaveBeenCalledWith('private-pool', true)
  expect(mock.create).not.toHaveBeenCalled()
})

test('an incomplete pool cannot silently launch with a different account', async () => {
  const { view } = await pooled([poolOf(['missing-id', 'second-id'])])
  const { catalog: { pools: [pool] }, base } = await view()
  expect(pool.partial).toBe(true)
  await expect(execute({ id: 'new', op: 'workspace.create', agent: 'claude-code',
    workspaceId: base.workspaceId, pool: pool.id, poolRevision: pool.revision }, connected)).rejects.toThrow()
  expect(mock.create).not.toHaveBeenCalled()
})

test('a new session or workspace starts in the chosen pool', async () => {
  const { view } = await pooled([poolOf(['second-id', null])])
  const { catalog: { pools: [pool] }, base, accounts } = await view()
  const q = { id: 'new', agent: 'claude-code', workspaceId: base.workspaceId, pool: pool.id, poolRevision: pool.revision }
  const split = { ...q, op: 'session.create' as const, paneId: base.paneId, generation: base.generation }
  for (const extra of [{ account: accounts[0].id }, { agent: 'codex' }, { poolRevision: 'old' }, { pool: undefined }])
    await expect(execute({ ...split, ...extra }, connected)).rejects.toThrow()
  const created = { workspaceId: base.workspaceId, paneId: 'new' }
  mock.split.mockReturnValue(created)
  expect(await execute(split, connected)).toEqual({ id: q.id, created })
  expect(mock.split.mock.calls[0][4]).toEqual({ accountId: 'second-id', poolId: 'private-pool' })
  mock.create.mockReturnValue(created)
  await execute({ ...q, op: 'workspace.create' }, connected)
  expect(mock.create).toHaveBeenCalledWith(expect.objectContaining({
    accountIds: ['second-id'], poolIds: ['private-pool'],
    accountSelections: { 'claude-code': { mode: 'pool', poolId: 'private-pool' } },
  }))
})

test('Tasks only accepts an authenticated PC-wide read without additional fields', async () => {
  const request = { id: 'monitor', op: 'tasks.get' } as const
  await expect(execute(request, () => false)).rejects.toBeDefined()
  for (const extra of [{ text: 'launch' }, { paneId: 'target' }, { action: 'abort' }, { workspaceId: 'w' }])
    await expect(execute({ ...request, ...extra }, connected)).rejects.toBeDefined()
})

test('media binds only exact registered assistant paths and refreshes after late registration', async () => {
  historyProfile()
  mock.session = 'first'
  const q = { ...request, generation: await generation(), op: 'thread.get' as const }
  const cursor = {}
  const path = 'C:/private/' + 'long/'.repeat(70) + 'frame.png'
  const messages = [
    { role: 'assistant', text: 'Saved ' + path + '.', key: 'a' },
    { role: 'assistant', text: '![shot](C:/elsewhere/frame.png)', key: 'b' },
    { role: 'user', text: path, key: 'c' },
    { role: 'assistant', text: 'https://example.org/' + path, key: 'd' },
    { role: 'assistant', text: '[Result](C:/other/frame%2Epng)', key: 'e' },
  ]
  mock.read.mockResolvedValueOnce(['v', { ...page, messages }])
  await execute(q, connected, cursor)
  useMediaStore.setState({ items: [{ ...shot, path }, shot] })
  mock.read.mockResolvedValueOnce(['v', { ...page, messages }])
  const result = await execute(q, connected, cursor)
  expect(mock.read.mock.lastCall?.[3]).toBeUndefined()
  const id = (await currentPane()).media![0].id
  expect(result.page?.messages.map(m => m.media)).toEqual([
    [{ start: 6, end: 6 + path.length, id, item: expect.objectContaining({ id, inline: true }) }], [], undefined, [], [],
  ])
})

test('an earlier page binds an independently linked media file to a new session and expires on removal', async () => {
  mock.agent = 'claude-code'
  const w = snapshot()
  w.cwd = 'C:/private'
  if (w.layout.type !== 'leaf') throw Error()
  delete w.layout.accountId
  w.layout.sessionId = 'original'
  useMediaStore.setState({ items: [shot] })
  const previous = (await currentPane()).media![0].id
  w.layout.sessionId = 'next'
  const pane = await currentPane()
  expect(pane.media).toBeUndefined()
  const probe = vi.mocked(checkDetectedMedia).mockReset().mockResolvedValueOnce([
    { path: shot.path, mtimeMs: 42, size: 196609 }, null, null,
  ])
  const text = '[old](C:/private/frame.png) [edit](<C:/private/frame.png (edited).png>) [clip](C:/private/frame.png!other.mp4)'
  mock.read.mockResolvedValueOnce(['v', { ...page, messages: [{ role: 'assistant', text, key: 'old' }] }])
  const result = await execute({ ...request, generation: pane.generation, op: 'thread.get', before: older }, connected)
  expect(probe).toHaveBeenCalledExactlyOnceWith('secret', [shot.path, 'C:/private/frame.png (edited).png', 'C:/private/frame.png!other.mp4'])
  const id = (await currentPane()).media![0].id
  expect(id).not.toBe(previous)
  expect(result.page?.messages[0].media).toEqual([{ start: 6, end: 6 + shot.path.length, id, item: expect.objectContaining({ id, inline: true }) }])
  const recent = Array.from({ length: 12 }, (_, i) => ({
    ...shot, shownAt: Date.now() + 100 + i, path: 'C:/private/new' + i + '.png',
  }))
  useMediaStore.setState({ items: [...recent, shot] })
  expect((await currentPane()).media?.map(item => item.name)).not.toContain('frame.png')
  useMediaStore.setState({ items: [] })
  expect((await currentPane()).media).toBeUndefined()
})

test.each(['codex', 'claude-code'])('media checks older workspace links once per live %s page, ignoring activity and traversal', async agent => {
  mock.agent = agent
  const w = snapshot()
  w.cwd = 'C:\\work'
  if (w.layout.type !== 'leaf') throw Error()
  delete w.layout.accountId
  w.layout.sessionId = 'live'
  const q = { ...request, generation: await generation(), op: 'thread.get' as const }
  const timestamp = Date.now()
  const path = 'C:/work/frame.png'
  const text = [path, 'D:/other/x.png', 'C:/work/../x.png', 'C:/workspace/x.png', 'C:/work/link.png',
    'C:/work/old.png', 'C:/work/swarmterm-clipboard/x.png', 'C:/work/a%20b.png', '[link](C:/work/c%20d.png)',
    'https://example.org/a_(C:/work/a.png)', 'C:/work/source.png (edited).png'].join('\n')
  const message = { text, key: 'latest', role: 'assistant', at: new Date(timestamp).toISOString() }
  const probe = vi.mocked(checkDetectedMedia).mockReset().mockResolvedValueOnce([
    { path, mtimeMs: timestamp, size: 40 },
    { path: 'D:/elsewhere/link.png', mtimeMs: timestamp, size: 40 },
    { path: 'C:/work/old.png', mtimeMs: timestamp - 3600000, size: 40 },
    null, { path: 'C:/work/c d.png', mtimeMs: 100, size: 20 },
  ])
  const detect = vi.spyOn(useMediaStore.getState(), 'detect').mockReturnValue(false)
  try {
    for (const row of [{ ...message, key: 'stale', at: new Date(0).toISOString() }, message, message]) {
      mock.read.mockResolvedValueOnce(['v', { ...page, messages: [row,
        { role: 'user', text: 'C:/work/ignored.png', key: 'next' },
        { role: 'assistant', activity: { kind: 'tool' }, text: 'C:/work/tool.png', key: 'tool' }] }])
      await execute(q, connected)
    }
    expect(probe).toHaveBeenCalledExactlyOnceWith('secret', [path, 'C:/work/link.png', 'C:/work/old.png', 'C:/work/a%20b.png', 'C:/work/c d.png', 'C:/work/source.png (edited).png'])
    expect(detect).toHaveBeenCalledTimes(3)
    for (const file of [path, 'C:/work/old.png', 'C:/work/c d.png'])
      expect(detect).toHaveBeenCalledWith(expect.objectContaining({ path: file, terminalId: 'secret', opened: true }))
  } finally {
    detect.mockRestore()
  }
})

test.each(['codex', 'claude-code'])('media recovers earlier phone images for %s across a transport retry', async agent => {
  mock.agent = agent
  const w = snapshot()
  if (w.layout.type !== 'leaf') throw Error()
  delete w.layout.accountId
  w.layout.sessionId = 'original'
  w.layout.uploadOwner = 'original-pane'
  const path = 'C:/app/swarmterm-phone-files/swarmterm-phone-' + 'A'.repeat(24) + '/attachment.jpg'
  const text = 'Test "' + path + '"'
  const q = { ...request, generation: await generation(), op: 'thread.get' as const, before: older }
  const load = async () => {
    mock.read.mockResolvedValueOnce(['v', { ...page, messages: [{ role: 'user', text, key: 'old' }] }])
    const result = await execute(q, connected)
    const ref = result.page!.messages[0].media![0]
    expect(text.slice(ref.start, ref.end)).toBe('"' + path + '"')
    expect(ref.item).toMatchObject({ name: 'attachment.jpg', inline: true, small: true, id: ref.id })
    return ref.id
  }
  const mediaId = await load()
  const read = { id: 'preview', op: 'media.read' as const, workspaceId: w.id, paneId: w.layout.id,
    generation: q.generation, mediaId, offset: 0 }
  clearPeerCatalogs({ keepSavedChats: true })
  phone.image.mockResolvedValueOnce(new Uint8Array([1, 2, 3]).buffer)
  expect((await execute(read, connected)).chunk?.data).toBe('AQID')
  expect(phone.image).toHaveBeenLastCalledWith('original-pane', path)
  phone.image.mockRejectedValueOnce('attachment-missing')
  await expect(execute(read, connected)).rejects.toThrow('expired or was removed')
  clearPeerCatalogs()
  await expect(execute(read, connected)).rejects.toThrow()
  expect(await load()).not.toBe(mediaId)
})

test('media keeps earlier assistant links independent of the recent gallery window', async () => {
  const w = snapshot()
  if (w.layout.type !== 'leaf') throw Error()
  delete w.layout.accountId
  w.layout.sessionId = 'active'
  w.cwd = 'C:/private'
  const paths = Array.from({ length: 23 }, (_, n) => 'C:/private/shot' + n + '.png')
  const hits = paths.map(path => ({ path, mtimeMs: 42, size: 196609 }))
  vi.mocked(checkDetectedMedia).mockReset().mockResolvedValueOnce(hits.slice(0, 20)).mockResolvedValueOnce(hits.slice(20))
  const text = paths.join('\n')
  mock.read.mockResolvedValueOnce(['v', { ...page, messages: [{ role: 'assistant', text, key: 'old' }] }])
  const q = { ...request, generation: await generation(), op: 'thread.get' as const, before: older }
  const result = await execute(q, connected)
  const refs = result.page!.messages[0].media!
  expect(refs).toHaveLength(23)
  expect(refs[22].item).toMatchObject({ inline: true, name: 'shot22.png' })
  vi.mocked(readRemoteMediaChunk).mockResolvedValueOnce(firstChunk)
  const response = await execute({ id: 'check', workspaceId: w.id, paneId: w.layout.id,
    generation: q.generation, op: 'media.read', mediaId: refs[22].id, offset: 0 }, connected)
  expect(response.chunk).toEqual(firstChunk)
})

test('media preserves an active gallery transfer when history pins its handle and rotates after reconnect', async () => {
  historyProfile()
  mock.session = 'active'
  const q = await mediaRequest()
  const read = vi.mocked(readRemoteMediaChunk)
  read.mockResolvedValueOnce(firstChunk).mockResolvedValueOnce({ ...firstChunk, data: 'AA==' })
  expect((await execute(q, connected)).chunk).toEqual(firstChunk)
  const pin = async () => {
    mock.read.mockResolvedValueOnce(['v', { ...page, messages: [{ role: 'assistant', text: shot.path, key: 'photo' }] }])
    const result = await execute({ ...request, op: 'thread.get', generation: q.generation }, connected)
    return result.page!.messages[0].media![0].id
  }
  expect(await pin()).toBe(q.mediaId)
  const next = { ...q, offset: MEDIA_CHUNK_BYTES, version: firstChunk.version }
  expect((await execute(next, connected)).chunk?.data).toBe('AA==')
  clearPeerCatalogs({ keepSavedChats: true })
  await expect(execute(next, connected)).rejects.toThrow()
  const mediaId = await pin()
  expect(mediaId).not.toBe(q.mediaId)
  read.mockResolvedValueOnce({ ...firstChunk, version: shot.version + ':' + 'c'.repeat(64) })
  await expect(execute({ ...q, mediaId }, connected)).rejects.toThrow()
  expect(read).toHaveBeenLastCalledWith(shot.path, 0, firstChunk.version, undefined)
})
