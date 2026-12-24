import { expect, test, vi } from 'vitest'
import type { SavedWorkspace, SavedLeaf } from '@/lib/saved-workspaces'
import { bootPanes, deferBootWrites, flushBoot, resyncBoot, syncBoot } from './boot-snapshot'

const pane: SavedLeaf = { type: 'leaf', agentId: 'claude-code', accountId: 'profile1',
  terminalId: 'x', sessionId: '12345678-1000-4000-8000-000000000000', cwd: 'C:/demo', shellId: 'pwsh' }
const ws: SavedWorkspace = { id: 'one', name: 'Test', cwd: pane.cwd, worktreeMode: false,
  updatedAt: 0, autoOpen: 0, layout: pane }
test('only eligible pinned sessions cross the boot boundary, with stable ids', () => {
  expect(bootPanes([{ ...ws, autoOpen: undefined }, { ...ws, worktreeMode: true },
    ...[{ sessionId: undefined }, { terminalId: undefined }, { agentId: 'terminal' },
      { worktreeBranch: 'side' }].map(fields => ({ ...ws, layout: { ...pane, ...fields } }))])).toEqual([])
  const rows = bootPanes([{ ...ws, layout: { type: 'split', direction: 'vertical', sizes: [1, 1],
    children: [pane, { ...pane, terminalId: 'y', agentId: 'codex', launchMode: 'dangerous' }] } }])
  expect(rows.map(p => p.terminalId)).toEqual(['x', 'y'])
  expect(rows[0].accountId).toBe('profile1')
  expect(rows[1]).not.toHaveProperty('launchMode')
  expect(rows[1]).not.toHaveProperty('shellId')
})

test('quit waits for queued saves and reports failed writes without breaking later saves', async () => {
  const invoke = vi.fn()
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } })
  try {
    let finish!: () => void
    invoke.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
      .mockRejectedValueOnce(new Error('disk full')).mockResolvedValueOnce(undefined)
    const error = vi.fn()
    syncBoot([ws], error)
    const flushed = flushBoot()
    syncBoot([], error)
    syncBoot([ws], error)
    await Promise.resolve()
    expect(invoke).toHaveBeenCalledTimes(1)
    finish()
    await flushed
    expect(error).toHaveBeenCalledOnce()
    expect(invoke).toHaveBeenCalledTimes(3)
    expect(invoke.mock.calls[1][1]).toEqual({ panes: [] })
  } finally { vi.unstubAllGlobals() }
})

test('a provisional desktop cannot overwrite the worker snapshot before acceptance', async () => {
  const invoke = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } })
  const release = deferBootWrites()
  try {
    syncBoot([], vi.fn())
    syncBoot([ws], vi.fn())
    await flushBoot()
    expect(invoke).not.toHaveBeenCalled()
    release()
    await flushBoot()
    expect(invoke).toHaveBeenCalledOnce()
    expect(invoke.mock.calls[0][1]).toEqual({ panes: bootPanes([ws]) })
  } finally { release(); vi.unstubAllGlobals() }
})

test('pairing repeats the last snapshot, which was refused before', async () => {
  const invoke = vi.fn().mockRejectedValueOnce(new Error('not paired')).mockResolvedValue(undefined)
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } })
  try {
    const error = vi.fn()
    syncBoot([ws], error)
    await flushBoot()
    expect(error).toHaveBeenCalledOnce()
    resyncBoot()
    await flushBoot()
    expect(invoke).toHaveBeenCalledTimes(2)
    expect(invoke.mock.calls[1][1]).toEqual({ panes: bootPanes([ws]) })
    expect(error).toHaveBeenCalledOnce()
  } finally { vi.unstubAllGlobals() }
})
