import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { collectLeaves } from '@/lib/layout-tree'
import { useAppStore } from '@/store/app-store'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import type { AgentSessionEvent } from '@/tauri/sessions'
import { accountSwitchDeps, useAccountSwitchScheduler } from './account-switch-runtime'

// Exercise the actual scheduler and its event listener. The fixture replaces
// only the PTY, profile lookup, lifecycle and Tauri event boundary.
const io = vi.hoisted(() => ({
  generation: 1,
  onSession: undefined as ((e: AgentSessionEvent) => void) | undefined,
  stop: undefined as (() => void) | undefined,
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
  readScreenText: () => [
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
vi.mock('@/tauri/agent-state', () => ({ onAgentSubagent: async () => () => {} }))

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
  }
)
