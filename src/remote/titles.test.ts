import { afterEach, expect, test, vi } from 'vitest'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { useAppStore, type Workspace } from '@/store/app-store'
import { useTerminalTitleStore } from '@/store/terminal-title-store'
import { clearTitles, inferredTitle, inventoryTitles } from './titles'

const read = vi.hoisted(() => vi.fn())
vi.mock('@/tauri/remote-titles', () => ({ remoteSessionTitles: read }))

const target = {
  agentId: 'claude-code',
  sessionId: '01a29081-7c1d-4e0a-9b2f-1a2b3c4d5e6f',
  accountId: 'profile-id',
  cwd: 'C:/Projects/Design',
}

function row(pane = target, title?: string) {
  const snapshot = inventoryTitles()
  const label = snapshot.label(pane, 'C:/Projects', 3, { id: 'terminal', raw: title })
  snapshot.finish()
  return label
}

afterEach(() => {
  useTerminalTitleStore.getState().clearTitle('alert-pane')
  clearTitles()
  read.mockReset()
  vi.restoreAllMocks()
})

const codex = { ...target, agentId: 'codex' }

// Exercise the OSC listener too: it sees title frames before inventory polls.
function osc(raw: string, pane: typeof target & { name?: string } = codex) {
  const id = 'alert-pane'
  useTerminalTitleStore.getState().setTitle(id, raw)
  const snapshot = inventoryTitles()
  const label = snapshot.label(pane, 'C:/Projects', 3, { id, raw })
  snapshot.finish()
  return label
}

test('Codex input alerts keep the useful OSC through animated, microphone and project-only frames', () => {
  expect(osc('Review shortcuts')).toBe('Review shortcuts')
  for (const raw of [
    '[ ! ] Action Required', '[ . ] Action Required', '● [ ! ] Action Required | Design',
    '[ . ] Action Required | codex | Design', '[ . ] Action Required | Design | codex',
    '[ ! ] Action Required | ', 'Action Required', '⠙ Action Required',
  ]) expect(osc(raw), raw).toBe('Review shortcuts')
  expect(read).not.toHaveBeenCalled()
})

test('Codex input alerts show a real remainder without rewriting legitimate conversation names', () => {
  expect(osc('[ ! ] Action Required | Review shortcuts')).toBe('Review shortcuts')
  expect(osc('● [ . ] Action Required | Review shortcuts')).toBe('Review shortcuts')
  expect(osc('[ ! ] Action Required | Shipping | Return labels')).toBe('Shipping | Return labels')
  expect(osc('[ ! ] Action Required | Action Required')).toBe('Action Required')
  expect(osc('Action Required for VAT')).toBe('Action Required for VAT')
  expect(osc('[ ! ] Action Required for VAT')).toBe('[ ! ] Action Required for VAT')
  expect(osc('[ ! ] Action Required', { ...codex, name: 'Action Required' })).toBe('Action Required')
  expect(row(target, '[ ! ] Action Required')).toBe('[ ! ] Action Required')
  expect(read).not.toHaveBeenCalled()
})

test('Codex input alerts with no useful remainder fall back to verified metadata, including a literal name', async () => {
  read.mockResolvedValue(['Action Required'])
  expect(osc('[ ! ] Action Required | Design')).toBe('codex · 3')
  await Promise.resolve()
  expect(osc('[ . ] Action Required')).toBe('Action Required')
  expect(osc('[ ! ] Action Required | C:\\Private\\Design')).toBe('Action Required')
  expect(read).toHaveBeenCalledOnce()
})

test.each(['before', 'after'])('Codex input alerts bind project-only frames when cwd changes %s the first poll', async when => {
  const original = useAppStore.getState().workspaces
  const workspace = (cwd: string): Workspace => ({
    id: 'one', name: 'Test', cwd, focusedLeafId: 'pane',
    broadcastActive: false, broadcastLeafIds: [], worktreeMode: false,
    layout: { ...codex, type: 'leaf', id: 'pane', terminalId: 'alert-pane', cwd },
  })
  const next = { ...codex, cwd: 'C:/Other' }
  const alert = '[ ! ] Action Required | Design'
  read.mockResolvedValue(['New topic'])
  try {
    useAppStore.setState({ workspaces: [workspace(codex.cwd)] })
    useTerminalTitleStore.getState().setTitle('alert-pane', alert)
    if (when === 'after') {
      expect(osc(alert)).toBe('codex · 3')
      await Promise.resolve()
    }
    useAppStore.setState({ workspaces: [workspace(next.cwd)] })
    expect(osc(alert, next)).toBe('codex · 3')
    await Promise.resolve()
    expect(osc('● [ . ] Action Required | Design', next)).toBe('New topic')
    expect(osc(alert, next)).toBe('New topic')
    expect(osc('Review changes', next)).toBe('Review changes')
  } finally {
    useAppStore.setState({ workspaces: original })
  }
})

test.each([
  { sessionId: codex.sessionId.slice(0, -1) + '0' },
  { accountId: 'other' },
  { cwd: 'C:/Other' },
  { agentId: 'claude-code' },
])('Codex input alerts cannot carry the previous OSC across %o', async change => {
  const next = { ...codex, ...change }
  read.mockResolvedValue(['Fresh topic'])
  expect(osc('First conversation')).toBe('First conversation')
  expect(osc('[ ! ] Action Required | First conversation', next)).toBe(next.agentId + ' · 3')
  await Promise.resolve()
  expect(osc('● [ . ] Action Required', next)).toBe('Fresh topic')
  expect(osc('[ ! ] Action Required | First conversation', next)).toBe('Fresh topic')
  expect(osc('Second conversation', next)).toBe('Second conversation')
})

test('conversation titles omit generic, synthetic, identifying and technical labels', () => {
  for (const raw of [
    '', '   ', '✳ Claude Code', '⠸ Working…', 'Queued', 'Codex CLI', 'OpenAI Codex', 'PowerShell', 'Codex - Design',
    'c:/PROJECTS/design', 'PS C:\\Users\\Me', '/home/me/project', 'Fix PROFILE-ID', 'me@example.net',
    '01A29081', 'task ' + target.sessionId, 'Review \u202e', 'Code\x1b]title', '<environment_context>',
  ]) expect(inferredTitle(raw, target), raw).toBeUndefined()
  expect(inferredTitle('◑  Customer   billing flow ', target)).toBe('Customer billing flow')
  expect(inferredTitle('✨'.repeat(500), target)).toHaveLength(160)
  expect(inferredTitle('codex · 01a29081', { ...target, sessionId: '' })).toBeUndefined()
})

test('conversation titles refresh names in the background without repeated polling or stale reuse', async () => {
  let now = 100
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  read.mockResolvedValueOnce(['First prompt']).mockResolvedValueOnce(['Renamed'])
    .mockRejectedValueOnce(Error('unavailable'))
  expect(row()).toBe('claude-code · 3')
  await Promise.resolve()
  expect(row()).toBe('First prompt')
  now += 1_000
  expect(row()).toBe('First prompt')
  expect(read).toHaveBeenCalledOnce()
  now += 15_000
  expect(row()).toBe('First prompt')
  await Promise.resolve()
  expect(row()).toBe('Renamed')
  now += 15_000
  row()
  await Promise.resolve()
  expect(row()).toBe('claude-code · 3')
  expect(read).toHaveBeenCalledTimes(3)
})

test('conversation titles stay bound to the exact session, profile and cwd across late results', async () => {
  let resolve!: (value: string[]) => void
  read.mockImplementationOnce(() => new Promise(done => { resolve = done })).mockResolvedValue([null])
  row()
  const next = { ...target, accountId: 'other' }
  row(next)
  resolve(['Previous account'])
  await Promise.resolve()
  expect(row(next)).toBe('claude-code · 3')
  await Promise.resolve()
  const layout = inventoryTitles()
  const both = [target, target, { ...target, cwd: 'C:/Other' }, { ...target, sessionId: target.sessionId.slice(0, -1) + '1' }]
  for (const pane of both) expect(layout.label(pane, 'C:/Projects', 3)).toBe('claude-code · 3')
  layout.finish()
  expect(read).toHaveBeenLastCalledWith([target, both[2], both[3]])
})

test('conversation titles never reuse old results across a disconnect or account replacement', async () => {
  read.mockResolvedValue(['New title'])
  row()
  clearTitles()
  await Promise.resolve()
  expect(row()).toBe('claude-code · 3')
  await Promise.resolve()
  expect(row()).toBe('New title')
  useAgentAccountsStore.setState({ accounts: [] })
  expect(row()).toBe('claude-code · 3')
})

test('conversation titles drop pending results after a profile is removed and restored', async () => {
  const prior = useAgentAccountsStore.getState().accounts
  const account = { id: target.accountId, agentId: 'claude-code' as const, name: 'Test', configDir: 'fixture' }
  try {
    useAgentAccountsStore.setState({ accounts: [account] })
    let release!: (names: string[]) => void
    read.mockImplementationOnce(() => new Promise(resolve => { release = resolve })).mockResolvedValue(['New title'])
    row()
    useAgentAccountsStore.setState({ accounts: [] })
    useAgentAccountsStore.setState({ accounts: [account] })
    release(['Expired title'])
    await Promise.resolve()
    expect(row()).toBe('claude-code · 3')
    await Promise.resolve()
    expect(row()).toBe('New title')
  } finally {
    useAgentAccountsStore.setState({ accounts: prior })
  }
})

test('conversation titles reject a previous session OSC while allowing a fresh title or an explicit name', async () => {
  read.mockResolvedValue(['From disk'])
  expect(row({ ...target, sessionId: '' }, '✳ First conversation')).toBe('First conversation')
  expect(row(target, 'First conversation')).toBe('First conversation')
  const other = { ...target, sessionId: target.sessionId.slice(0, -1) + '0' }
  expect(row(other, '◑ First conversation')).toBe('claude-code · 3')
  await Promise.resolve()
  expect(row(other, 'First conversation')).toBe('From disk')
  expect(row(other, 'Another conversation')).toBe('Another conversation')
  const named = { ...other, name: 'My personal title' }
  expect(row(named, 'Another conversation')).toBe('My personal title')
  expect(read).toHaveBeenCalledOnce()
})

test('conversation titles never look up unsupported, invalid or unnamed sessions', () => {
  expect(row({ ...target, agentId: 'terminal' }, 'Hidden shell title')).toBe('terminal · 3')
  expect(row({ ...target, sessionId: '../outside' })).toBe('claude-code · 3')
  expect(row({ ...target, sessionId: '' })).toBe('claude-code · 3')
  expect(read).not.toHaveBeenCalled()
})

test('conversation titles cap each batch and keep unprocessed rows eligible on the next tick', async () => {
  read.mockResolvedValue([])
  function inventory() {
    const snapshot = inventoryTitles()
    for (let i = 0; i < 70; i++) {
      const sessionId = target.sessionId.slice(0, -4) + String(i).padStart(4, '0')
      snapshot.label({ ...target, sessionId }, target.cwd, i + 1)
    }
    snapshot.finish()
  }
  inventory()
  inventory()
  expect(read).toHaveBeenCalledOnce()
  expect(read.mock.calls[0][0]).toHaveLength(64)
  await Promise.resolve()
  inventory()
  expect(read.mock.calls[1][0]).toHaveLength(6)
})
