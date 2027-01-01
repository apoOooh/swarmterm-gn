import { beforeEach, expect, it, vi } from 'vitest'
import { beforeSignIn, useBootPanes } from './boot-panes'
import { moveToDesktop } from './desktop-move'
import type { LeafNode } from './layout-tree'

const sessionId = '018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e6f'
const pane: LeafNode = { type: 'leaf', id: 'p', terminalId: 't', agentId: 'codex', sessionId, accountId: 'a' }
const io = vi.hoisted(() => ({
  resume: vi.fn(), inspect: vi.fn(), jobs: vi.fn(), spawn: 'boot', sinceMs: 1,
  state: 'idle', empty: true, queue: false, requested: false, rev: 1, active: true
}))
vi.mock('@/store/app-store', () => ({ useAppStore: { getState: () => ({
  workspaces: [{ id: 'w', cwd: 'C:/sample', layout: pane }], resumePaneSession: io.resume
}) } }))
vi.mock('@/store/agent-state-store', () => ({ useAgentStateStore: { getState: () => ({ byId: { t: io } }) } }))
vi.mock('@/store/pending-switch-store', () => ({ usePendingSwitchStore: { getState: () => ({ byId: {}, recovery: {} }) } }))
vi.mock('@/store/subagent-store', () => ({ useSubagentStore: { getState: () => ({ byId: {} }) } }))
vi.mock('@/store/terminal-typing-store', () => ({
  useTerminalTypingStore: { getState: () => ({ inputRev: { t: io.rev } }) }
}))
vi.mock('@/tauri/sessions', () => ({ inspectSavedWorkspace: io.inspect }))
vi.mock('@/tauri/terminal', () => ({ isTerminalAgentAlive: async () => true, terminalBackgroundWork: io.jobs }))
vi.mock('@/remote/delivery', () => ({ isSending: () => false, typedJustNow: () => false }))
vi.mock('./terminal-registry', () => ({
  getRemoteInput: () => ({ input: 'message', composer: { empty: io.empty }, queue: io.queue }),
  getRemoteScreen: () => ({ requestedAt: io.requested ? 1 : undefined }), getTerminalAccountId: () => pane.accountId,
  getTerminalAgentId: () => pane.agentId, getTerminalDraftInfo: () => ({ composing: false }),
  getTerminalGeneration: () => 1, getTerminalSpawnId: () => io.spawn, getTerminalStatus: () => ({ kind: 'running' }),
  isTerminalMounted: () => true, paneHasPromptDraft: () => false, readScreenText: () => ''
}))
const move = () => moveToDesktop(pane, 'boot', () => io.active)
beforeEach(() => {
  vi.clearAllMocks()
  Object.assign(io, { state: 'idle', sinceMs: 1, spawn: 'boot', rev: 1, active: true, requested: false, empty: true, queue: false })
  pane.agentId = 'codex'
  io.inspect.mockResolvedValue({ rootAvailable: true, panes: [{ sessionAvailable: true, directoryAvailable: true }] })
  io.jobs.mockResolvedValue('')
  useBootPanes.setState({ spawns: new Map([['t', 'boot']]) })
})

it.each(['codex', 'claude-code'])('restarts only the original %s conversation, once', async agent => {
  pane.agentId = agent
  expect(beforeSignIn('t', 'desktop')).toBe(false)
  expect(await Promise.all([move(), move()])).toEqual([true, false])
  expect(io.resume).toHaveBeenCalledExactlyOnceWith('w', 'p', sessionId, 'boot')
})
it.each(['draft', 'question', 'queue', 'working', 'different turn', 'restarted', 'typed', 'disconnected', 'command', 'unknown'])(
  'preserves the original process after %s during the check', async reason => {
    io.jobs.mockImplementationOnce(async () => {
      if (reason === 'draft') io.empty = false
      if (reason === 'question') io.requested = true
      if (reason === 'queue') io.queue = true
      if (reason === 'working') io.state = 'working'
      if (reason === 'different turn') io.sinceMs++
      if (reason === 'restarted') io.spawn = 'new'
      if (reason === 'typed') io.rev++
      if (reason === 'disconnected') io.active = false
      return reason === 'command' ? 'build' : reason === 'unknown' ? null : ''
    })
    expect(await move()).toBe(false)
    expect(io.jobs).toHaveBeenCalledOnce()
    expect(io.resume).not.toHaveBeenCalled()
  })
it('requires a verified takeover and the saved history', async () => {
  useBootPanes.setState({ spawns: new Map() })
  expect(await move()).toBe(false)
  expect(io.inspect).not.toHaveBeenCalled()
  useBootPanes.setState({ spawns: new Map([['t', 'boot']]) })
  io.inspect.mockResolvedValueOnce({ rootAvailable: true, panes: [{ directoryAvailable: true, sessionAvailable: false }] })
  expect(await move()).toBe(false)
  expect(io.resume).not.toHaveBeenCalled()
})
