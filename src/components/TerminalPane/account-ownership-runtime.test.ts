import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { collectLeaves } from '@/lib/layout-tree'
import { useAppStore } from '@/store/app-store'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import type { AgentSessionEvent } from '@/tauri/sessions'
import { accountSwitchDeps, sessionCopyPending, setSessionCopyObserver, useAccountSwitchScheduler } from './account-switch-runtime'

// Exercise the actual scheduler and its event listener. The fixture replaces
// only the PTY, profile lookup, lifecycle and Tauri event boundary.
const io = vi.hoisted(() => ({
  generation: 1,
  screen: undefined as string | undefined,
  onSession: undefined as ((e: AgentSessionEvent) => void) | undefined,
  stop: undefined as (() => void) | undefined,
  log: vi.fn(),
  match: vi.fn(async () => true),
  write: vi.fn(async () => {})
}))

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useEffect: (mount: () => () => void) => { io.stop = mount() }
}))
vi.mock('@/lib/terminal-registry', () => ({
  getTerminalGeneration: () => io.generation,
  getTerminalSpawnId: () => 'spawn-' + io.generation,
  getTerminalStatus: () => ({ kind: 'running' }),
  getTerminalAgentId: () => 'claude-code',
  getTerminalAccountId: () => 'b',
  getKeyEventCount: () => 0,
  readScreenText: () => io.screen ?? [
    'This session belongs to another account', 'Started as    another account',
    'Logged in as  b@example.test (Org)', '❯ Exit Claude Code', '  Change login',
    '  Copy to b@example.test (Org) and continue', 'enter to confirm · esc to exit'
  ].join('\n')
}))
vi.mock('@/tauri/sessions', () => ({
  onAgentSession: async (cb: (e: AgentSessionEvent) => void) => {
    io.onSession = cb
    return () => { io.onSession = undefined }
  },
  matchesClaudeRecipient: io.match, transferAgentSession: vi.fn()
}))
vi.mock('@/tauri/terminal', () => ({ writeTerminalChecked: io.write, isTerminalAgentAlive: async () => true }))
vi.mock('@/tauri/diagnostics', () => ({ poolLog: io.log }))
vi.mock('@/tauri/agent-state', () => ({ onAgentSubagent: async () => () => {}, onAgentHook: async () => () => {} }))

const carried = '11111111-2222-4333-8444-555555555555'
const current = () => collectLeaves(useAppStore.getState().workspaces[0].layout)[0]
const observe = (spawnId: string, sessionId = carried) => {
  io.onSession?.({ terminalId: current().terminalId, agentId: 'claude-code', spawnId, sessionId, atMs: Date.now() })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  vi.stubGlobal('window', { setInterval, clearInterval, localStorage: { getItem: () => 'full' } })
  io.generation = 1
  io.screen = undefined
  useAppStore.setState({ workspaces: [] })
  useAppStore.getState().createWorkspace({ cwd: 'C:/project', terminalCount: 1, agentIds: ['claude-code'] })
  useAppStore.getState().recordPaneSession(current().terminalId, 'claude-code', carried)
  useAccountSwitchScheduler()
})

afterEach(async () => {
  io.stop?.()
  await vi.advanceTimersByTimeAsync(0)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it.each(['verified', 'missing', 'old spawn', 'wrong session', 'no pin', 'relogin', 'broadcast'])(
  'checks the pinned login and new spawn observation before any ownership key (%s)', async mode => {
    const { terminalId, id } = current()
    accountSwitchDeps.apply({
      terminalId, leafId: id, agentId: 'claude-code', generation: 1,
      source: 'user', sessionId: carried, from: undefined, to: 'b', queuedAt: Date.now(),
      binding: { toIdentity: mode === 'no pin' ? undefined : 'approved-b' }
    }, true)
    expect(current().resumeSessionId).toBe(carried)
    useTerminalTypingStore.getState().clearTyping(terminalId, 'respawn')
    io.generation = 2
    if (mode !== 'missing') {
      // A caller may already have populated the store with a requested or
      // earlier id. Require an authenticated observation for this spawn too.
      useAppStore.getState().recordPaneSession(terminalId, 'claude-code', carried)
      if (mode === 'wrong session') observe('spawn-2', '22222222-2222-4333-8444-555555555555')
      observe(mode === 'old spawn' ? 'spawn-1' : 'spawn-2')
    }
    if (mode === 'relogin') io.match.mockResolvedValue(false)
    if (mode === 'broadcast') io.match.mockImplementationOnce(async () => {
      useTerminalTypingStore.getState().noteInput(terminalId, '\x1b[B')
      return true
    })
    await vi.advanceTimersByTimeAsync(410)
    if (['verified', 'relogin', 'broadcast'].includes(mode)) {
      expect(io.match).toHaveBeenCalledWith('b', 'b@example.test (Org)', 'approved-b')
    } else expect(io.match).not.toHaveBeenCalled()
    if (mode === 'verified') expect(io.write).toHaveBeenCalledWith(terminalId, 'spawn-2', '\x1b[B')
    else expect(io.write).not.toHaveBeenCalled()
    if (mode === 'relogin') expect(io.log).toHaveBeenCalledExactlyOnceWith(terminalId, 'ownership', {
      kind: 'stopped', reason: 'dialog-changed', keys: 0, seen: true
    })
  }
)

const copyId = '33333333-2222-4333-8444-555555555555'
const ownership = (cursor: number) => [
  'This session belongs to another account', 'Started as    another account',
  'Logged in as  b@example.test (Org)', ...['Exit Claude Code', 'Change login', 'Copy to b@example.test (Org) and continue']
    .map((text, i) => (i === cursor ? '❯ ' : '  ') + text), 'enter to confirm · esc to exit'
].join('\n')

it('answers a wrapped pool copy and consent after the hook catches up, logging only the result', async () => {
  const { terminalId, id } = current()
  const dialog = (cursor: number) => ownership(cursor)
    .replace('Logged in as  b@example.test (Org)', 'Logged in as  b@example.test\n    (Org)')
    .replace('Copy to b@example.test', 'Copy to b@exam\n    ple.test')
  const consent = (yes: boolean) => [
    'Copy this session to', 'b@example.test (Org)?',
    "Continuing this conversation in a new account shares its history, including the files that Claude read, with that account. Its organization's admins may be able to read it.",
    yes ? '❯ Continue' : '  Continue', yes ? '  Go Back' : '❯ Go Back',
    'enter to confirm · esc to cancel'
  ].join('\n')
  io.screen = dialog(0)
  const frames = [dialog(1), dialog(2), consent(false), consent(true), '❯ ']
  io.write.mockImplementation(async () => { io.screen = frames.shift() })
  accountSwitchDeps.apply({
    terminalId, leafId: id, agentId: 'claude-code', generation: 1, source: 'pool', sessionId: carried,
    from: undefined, to: 'b', queuedAt: Date.now(), binding: { toIdentity: 'approved-b' }
  }, true)
  useTerminalTypingStore.getState().clearTyping(terminalId, 'respawn')
  io.generation = 2
  await vi.advanceTimersByTimeAsync(1_200)
  expect(io.write).not.toHaveBeenCalled()
  useAppStore.getState().recordPaneSession(terminalId, 'claude-code', carried)
  observe('spawn-2')
  await vi.advanceTimersByTimeAsync(3_000)
  expect(io.write.mock.calls).toEqual(['\x1b[B', '\x1b[B', '\r', '\x1b[A', '\r'].map(key => [terminalId, 'spawn-2', key]))
  expect(io.match.mock.calls).toEqual(Array(5).fill(['b', 'b@example.test (Org)', 'approved-b']))
  expect(io.log).toHaveBeenCalledExactlyOnceWith(terminalId, 'ownership', { kind: 'answered', keys: 5, consent: true })
})

it.each(['copy', 'other process', 'too late', 'no answer'])('links a copied session only to its own answered dialog (%s)', async mode => {
  const copied = vi.fn()
  setSessionCopyObserver(copied)
  const { terminalId, id } = current()
  io.screen = mode === 'no answer' ? '❯ ' : ownership(0)
  let cursor = 0
  io.write.mockImplementation((async (_t: string, _s: string, key: string) => {
    io.screen = key === '\r' ? '❯ ' : ownership(++cursor)
  }) as never)
  io.match.mockResolvedValue(true)
  accountSwitchDeps.apply({
    terminalId, leafId: id, agentId: 'claude-code', generation: 1, source: 'pool', sessionId: carried,
    from: undefined, to: 'b', queuedAt: Date.now(), binding: { toIdentity: 'approved-b' }
  }, true)
  useTerminalTypingStore.getState().clearTyping(terminalId, 'respawn')
  io.generation = 2
  useAppStore.getState().recordPaneSession(terminalId, 'claude-code', carried)
  observe('spawn-2')
  const resumed = Date.now()
  // The dialog may be drawn after the session report.
  if (mode === 'no answer') expect(sessionCopyPending(terminalId, resumed)).toBe(true)
  await vi.advanceTimersByTimeAsync(3_500)
  expect(sessionCopyPending(terminalId, resumed)).toBe(mode !== 'no answer')
  if (mode === 'no answer') {
    // Left to the user: wait for as long as the dialog is on screen.
    io.screen = ownership(0)
    expect(sessionCopyPending(terminalId, resumed)).toBe(true)
    io.screen = '❯ '
  }
  if (mode === 'too late') await vi.advanceTimersByTimeAsync(31_000)
  observe(mode === 'other process' ? 'spawn-1' : 'spawn-2', copyId)
  if (mode === 'copy') {
    expect(copied).toHaveBeenCalledExactlyOnceWith(terminalId, 'spawn-2', carried, copyId)
    expect(sessionCopyPending(terminalId, resumed)).toBe(false)
  } else expect(copied).not.toHaveBeenCalled()
  setSessionCopyObserver(undefined)
})
