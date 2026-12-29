import { beforeEach, describe, expect, it, vi } from 'vitest'
import { autoOpenList, SESSION_KEY, type SavedWorkspace } from '@/lib/saved-workspaces'
import { prepareSavedWorkspace, savedLeaves } from '@/lib/saved-workspace-restore'
import { collectLeaves } from '@/lib/layout-tree'
import { useAppStore } from './app-store'
import { verifyPreparedOwners, prepareWorkspaceHandoff, resetSeenWorkspaceIds, useSavedWorkspacesStore, wireSavedWorkspaces, flushSavedWorkspaces } from './saved-workspaces-store'

const entry = (id: string, updatedAt: number): SavedWorkspace => ({
  id, name: id, cwd: '/p', worktreeMode: false, updatedAt,
  layout: { type: 'leaf', id: `leaf-${id}`, agentId: 'terminal', shellId: 'default', cwd: '/p' } as SavedWorkspace['layout']
})

describe('save() with the pin-new setting', () => {
  beforeEach(() => { resetSeenWorkspaceIds(); useSavedWorkspacesStore.setState({ entries: [], writable: true, pinNew: false }) })

  it('leaves new workspaces unpinned while the setting is off', () => {
    useSavedWorkspacesStore.getState().save([entry('a', 1)])
    expect(autoOpenList(useSavedWorkspacesStore.getState().entries)).toHaveLength(0)
  })

  it('pins a new workspace once and keeps a later unpin across snapshots', () => {
    useSavedWorkspacesStore.setState({ pinNew: true })
    const { save, setAutoOpen } = useSavedWorkspacesStore.getState()
    save([entry('pin-once', 1)])
    expect(autoOpenList(useSavedWorkspacesStore.getState().entries).map(w => w.id)).toEqual(['pin-once'])
    setAutoOpen('pin-once', false)
    save([entry('pin-once', 2)])
    expect(autoOpenList(useSavedWorkspacesStore.getState().entries)).toHaveLength(0)
  })
})

it.each([null, '{"version":2,"workspaces":[]}'])(
  'does not replace boot permissions after a failed workspace read %s', async raw => {
  const invoke = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: { invoke }, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    localStorage: { getItem() { if (raw === null) throw new Error('unavailable'); return raw } },
  })
  try {
    const dispose = wireSavedWorkspaces()
    try {
      await flushSavedWorkspaces()
      expect(useSavedWorkspacesStore.getState().writable).toBe(false)
      expect(invoke.mock.calls.map(args => args[0])).not.toContain('save_boot_panes')
    } finally { dispose() }
  } finally { vi.unstubAllGlobals() }
})

describe('transfer after successful native host discovery', () => {
  const fact = { terminalId: 'original', spawnId: 'generation', pid: 1, cwd: '/p',
    meta: { agentId: 'codex', sessionId: '12345678-0000-4000-8000-123456789abc', accountId: null } }
  const startup = {
    ...entry('pinned', 1), autoOpen: 0,
    layout: { ...entry('pinned', 1).layout, agentId: 'codex', terminalId: 'original',
      sessionId: '12345678-0000-4000-8000-123456789abc' },
  }
  function fixture(result: unknown, workspaces: SavedWorkspace[] = [startup]) {
    const invoke = vi.fn(async (command: string) => {
      if (command !== 'terminal_host_detached') return
      if (result instanceof Error) throw result
      return result
    })
    const storage = {
      getItem: vi.fn((key: string) => key === SESSION_KEY ? null : JSON.stringify({ version: 1, workspaces })),
      setItem: vi.fn(),
    }
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke }, localStorage: storage })
    return { invoke, storage }
  }

  it.each([
    { name: 'rejected IPC', result: new Error('transport failed') },
    { name: 'empty response', result: [] },
    { name: 'missing terminal', result: [{ ...fact, terminalId: 'other' }] },
    { name: 'replaced generation', result: [{ ...fact, spawnId: 'newer' }] },
    { name: 'changed cwd', result: [{ ...fact, cwd: '/other' }] },
    { name: 'changed agent', result: [{ ...fact, meta: { ...fact.meta, agentId: 'claude-code' } }] },
    { name: 'wrong account', result: [{ ...fact, meta: { ...fact.meta, accountId: 'other' } }] },
    { name: 'unknown account', result: [{ ...fact, meta: { ...fact.meta, accountId: undefined } }] },
    { name: 'ambiguous response', result: [fact, fact] },
    { name: 'missing startup owner', result: [fact], missing: true },
  ])('refuses $name before any restore, keep or persistence', async test => {
    const { invoke, storage } = fixture(test.result, 'missing' in test ? [] : [startup])
    try {
      await expect(prepareWorkspaceHandoff([['original', 'generation']])).rejects.toThrow()
      expect(invoke.mock.calls.map(args => args[0])).toEqual(['terminal_host_detached'])
      expect(storage.setItem).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })

  it.each(['accountAvailable', 'sessionAvailable', 'directoryAvailable'])(
    'rejects inspection fallback when %s is false', key => {
      const named: SavedWorkspace = { ...startup, layout: { type: 'leaf', cwd: fact.cwd,
        terminalId: fact.terminalId, shellId: 'default', ...fact.meta, accountId: 'named' } }
      const pane = { ...fact, meta: { ...fact.meta, accountId: 'named' } }
      const required = new Map([[fact.terminalId, { workspaceId: named.id, sessionId: fact.meta.sessionId, pane }]])
      verifyPreparedOwners(named, required)
      const result = prepareSavedWorkspace(named, { rootAvailable: true, panes: [
        { directoryAvailable: true, sessionAvailable: true, accountAvailable: true, [key]: false },
      ] }, {}, {})
      expect(() => verifyPreparedOwners(result.saved, required)).toThrow('no longer matches')
    })

  it('recognises a running pane whose session changed since it started', async () => {
    const sessionId = '12345678-0000-4000-8000-123456789abd'
    const cleared = { ...startup, layout: { ...startup.layout, sessionId } }
    const { invoke } = fixture([fact], [cleared])
    const answer = invoke.getMockImplementation()!
    // No file for the new session exists before its first message.
    invoke.mockImplementation(async command => command === 'inspect_saved_workspace'
      ? { rootAvailable: true, panes: [{ directoryAvailable: true, sessionAvailable: false }] }
      : answer(command))
    const leaves = () => useAppStore.getState().workspaces.flatMap(w => collectLeaves(w.layout))
    useAppStore.setState({ workspaces: [] })
    try {
      const { commit } = await prepareWorkspaceHandoff([['original', 'generation']])
      const store = useSavedWorkspacesStore.getState()
      store.hydrate()
      await store.open(cleared.id)
      expect(useSavedWorkspacesStore.getState().notice).toBeNull()
      expect(leaves()).toMatchObject([{ terminalId: 'original', sessionId }])
      commit()
      // An ordinary open still starts fresh when the session file is missing.
      useAppStore.setState({ workspaces: [] })
      await store.open(cleared.id)
      expect(useSavedWorkspacesStore.getState().notice).toBeTruthy()
      expect(leaves()).toHaveLength(1)
      expect(leaves()[0].sessionId).toBeUndefined()
    } finally {
      useAppStore.setState({ workspaces: [] })
      vi.unstubAllGlobals()
    }
  })

  it('takes over a session the phone started, before Codex named its id', async () => {
    const fresh = { ...fact, terminalId: 'fresh', spawnId: 'other', meta: { agentId: 'codex', accountId: null,
      fresh: { workspaceId: 'recovery', workspaceName: 'Recovery', name: 'Codex' } } }
    const { invoke, storage } = fixture([fact, fresh])
    const answer = invoke.getMockImplementation()!
    invoke.mockImplementation(async command => command === 'inspect_saved_workspace'
      ? { rootAvailable: true, panes: [{ directoryAvailable: true, sessionAvailable: false }] }
      : answer(command))
    useAppStore.setState({ workspaces: [] })
    const all: [string, string][] = [['original', 'generation'], ['fresh', 'other']]
    try {
      const { expected, commit } = await prepareWorkspaceHandoff(all)
      expect(expected).toEqual(all)
      const store = useSavedWorkspacesStore.getState()
      store.hydrate()
      await store.openAutostart()
      expect(useSavedWorkspacesStore.getState().notice).toBeNull()
      expect(useAppStore.getState().workspaces.map(w => [w.savedId, collectLeaves(w.layout).map(l => l.terminalId)]))
        .toEqual([['pinned', ['original']], ['recovery', ['fresh']]])
      expect(storage.setItem).not.toHaveBeenCalled()
      commit()
      expect(storage.setItem.mock.calls[0][1]).toContain('"recovery"')
    } finally {
      useAppStore.setState({ workspaces: [] })
      vi.unstubAllGlobals()
    }
  })

  it('takes over two saved sessions and a new one the phone added to their workspace', async () => {
    const cwd = 'C:\\work'
    const ids = ['677b83c9-69b7-4b70-a1f6-6dfe48e66a6b', 'a3c219b2-0135-4d23-9149-83b856b27e79', '5d0c7f0e-8a51-4c1e-9d0b-3f6a2b7c9e10']
    const sessions = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', 'ebcebfb4-fe1e-4c1a-a038-45f8e32ef3b0']
    // `meta` as host.mjs sends it: the supervisor's launch plus its own keys.
    const pane = (i: number, agentId: string, more = {}) => ({ terminalId: ids[i], spawnId: `spawn-${i}`, pid: i + 1, cwd,
      meta: { agentId, accountId: null, claudeConfigDir: null, worktreeMode: false, ...more,
        bootIdentity: `identity-${i}`, sessionToken: `token-${i}` } })
    const leaf = (i: number, agentId: string, launchMode: string, name: string) => ({ type: 'leaf' as const, agentId,
      shellId: 'powershell' as const, cwd, launchMode, name, terminalId: ids[i], sessionId: sessions[i] })
    const work: SavedWorkspace = { id: 'e2e-ws', name: 'Work', cwd, worktreeMode: false, updatedAt: 1, autoOpen: 1,
      layout: { type: 'split', direction: 'horizontal', sizes: [50, 50],
        children: [leaf(0, 'claude-code', 'default', 'Main Claude'), leaf(1, 'codex', 'auto', 'Main Codex')] } }
    const { invoke, storage } = fixture([pane(0, 'claude-code'), pane(1, 'codex'), pane(2, 'claude-code',
      { fresh: { workspaceId: work.id, workspaceName: work.name, name: 'Claude Code', sessionId: sessions[2] } })], [work])
    const answer = invoke.getMockImplementation()!
    // The new session has no file before its first message.
    invoke.mockImplementation(async command => command === 'inspect_saved_workspace'
      ? { rootAvailable: true, panes: [true, true, false].map(sessionAvailable => ({ directoryAvailable: true, sessionAvailable })) }
      : answer(command))
    useAppStore.setState({ workspaces: [] })
    const all = ids.map((id, i): [string, string] => [id, `spawn-${i}`])
    try {
      const { expected, commit } = await prepareWorkspaceHandoff(all)
      expect(expected).toEqual(all)
      const store = useSavedWorkspacesStore.getState()
      store.hydrate()
      await store.openAutostart()
      expect(useSavedWorkspacesStore.getState().notice).toBeNull()
      const open = useAppStore.getState().workspaces
      expect(open.map(w => w.savedId)).toEqual([work.id])
      expect(collectLeaves(open[0].layout).map(l => [l.terminalId, l.sessionId])).toEqual(ids.map((id, i) => [id, sessions[i]]))
      expect(storage.setItem).not.toHaveBeenCalled()
      commit()
      expect(storage.setItem).toHaveBeenCalledTimes(1)
      const { workspaces } = JSON.parse(storage.setItem.mock.calls[0][1]) as { workspaces: SavedWorkspace[] }
      expect(workspaces.map(w => w.id)).toEqual([work.id])
      const stored = savedLeaves(workspaces[0].layout)
      expect(stored.map(l => l.terminalId)).toEqual(ids)
      expect(stored.map(l => l.sessionId)).toEqual(sessions)
    } finally {
      useAppStore.setState({ workspaces: [] })
      vi.unstubAllGlobals()
    }
  })

  it('leaves a pane alone whose workspace no longer opens on start', async () => {
    const { autoOpen: _, ...unpinned } = startup
    const other = { ...fact, terminalId: 'second', spawnId: 'other' }
    const second = { ...startup, id: 'second', layout: { ...startup.layout, terminalId: 'second',
      sessionId: '12345678-0000-4000-8000-123456789abe' } }
    fixture([fact, other], [unpinned, second])
    try {
      const { expected } = await prepareWorkspaceHandoff([['original', 'generation'], ['second', 'other']])
      expect(expected).toEqual([['second', 'other']])
    } finally { vi.unstubAllGlobals() }
  })

  it('checks a former pin included in the desktop session before reattaching it', async () => {
    const { autoOpen: _, ...unpinned } = startup
    const { storage } = fixture([fact], [unpinned])
    storage.getItem.mockImplementation(key => key === SESSION_KEY
      ? JSON.stringify({ version: 1, open: [{ id: unpinned.id, focus: 0 }] })
      : JSON.stringify({ version: 1, workspaces: [unpinned] }))
    try {
      await expect(prepareWorkspaceHandoff([['original', 'other']])).rejects.toThrow()
      const { expected, commit } = await prepareWorkspaceHandoff([['original', 'generation']])
      expect(expected).toEqual([['original', 'generation']])
      storage.getItem.mockReturnValue(null)
      const store = useSavedWorkspacesStore.getState()
      store.hydrate()
      expect(useSavedWorkspacesStore.getState().session?.open).toEqual([{ id: unpinned.id, focus: 0 }])
      await flushSavedWorkspaces()
      expect(storage.setItem).not.toHaveBeenCalled()
      commit()
    } finally { vi.unstubAllGlobals() }
  })

  it('pins verified storage and defers all writes until desktop acknowledgement', async () => {
    const { invoke, storage } = fixture([fact])
    try {
      const { commit } = await prepareWorkspaceHandoff([['original', 'generation']])
      storage.getItem.mockReturnValue('{}')
      const store = useSavedWorkspacesStore.getState()
      store.hydrate()
      expect(useSavedWorkspacesStore.getState().entries[0].layout).toMatchObject({ terminalId: 'original' })
      store.save([entry('another', 2)])
      await flushSavedWorkspaces()
      expect(storage.setItem).not.toHaveBeenCalled()
      expect(invoke.mock.calls.map(args => args[0])).toEqual(['terminal_host_detached'])
      commit()
      await flushSavedWorkspaces()
      expect(storage.setItem).toHaveBeenCalledTimes(1)
      expect(storage.setItem.mock.calls[0][1]).toContain('original')
    } finally { vi.unstubAllGlobals() }
  })
})
