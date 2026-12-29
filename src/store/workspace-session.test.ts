import { expect, it, vi } from 'vitest'
import { collectLeaves } from '@/lib/layout-tree'
import { readSaved, readSession, SESSION_KEY, storeSaved, storeSession, type SavedLeaf, type SavedWorkspace } from '@/lib/saved-workspaces'
import { useAppStore } from './app-store'
import { flushSavedWorkspaces, useSavedWorkspacesStore, wireSavedWorkspaces } from './saved-workspaces-store'

it('keeps the previous session intact through partial startup, then follows order, focus, close and forget', async () => {
  const values = new Map<string, string>()
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => values.set(key, value)),
  }
  const leaf = (id: string): SavedLeaf => ({ type: 'leaf', agentId: 'terminal', cwd: '/p', shellId: 'default', terminalId: id })
  const entry = (id: string): SavedWorkspace => ({
    id, name: id, cwd: '/' + id, updatedAt: 1, worktreeMode: false,
    layout: { type: 'split', direction: 'vertical', sizes: [60, 40], children: [leaf(id), leaf(id + '-2')] },
  })
  storeSaved(storage, [entry('a'), { ...entry('pin'), autoOpen: 0 }, entry('b'), entry('missing'), entry('closed')])
  const previous = { open: ['b', 'missing', 'pin', 'a'].map(id => ({ id, focus: 1 })), activeId: 'b' }
  storeSession(storage, previous)
  let resume!: () => void
  const wait = new Promise<void>(resolve => { resume = resolve })
  const invoke = vi.fn(async (command: string, args?: { cwd: string }) => {
    if (command === 'deployment_request') return null
    if (command === 'terminal_host_detached') return [{ terminalId: 'b', cwd: '/live', meta: null }]
    if (command === 'terminal_host_get_settings') return { enabled: true }
    if (command === 'inspect_saved_workspace') {
      if (args?.cwd === '/b') await wait
      return { rootAvailable: args?.cwd !== '/missing', panes: [0, 1].map(() => ({ directoryAvailable: true, sessionAvailable: true })) }
    }
    return []
  })
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: { invoke }, localStorage: storage, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  })
  const app = useAppStore.getState
  const saved = useSavedWorkspacesStore.getState
  const dispose = wireSavedWorkspaces()
  try {
    await vi.waitFor(() => expect(app().workspaces).toHaveLength(1))
    await flushSavedWorkspaces()
    expect(saved().autostarting).toBe(true)
    expect(readSession(storage)).toEqual(previous)
    resume()
    await vi.waitFor(() => expect(saved().autostarting).toBe(false))
    expect(saved().notice).toContain('/missing')
    const [pin, b, a] = app().workspaces
    expect(app().workspaces.map(w => w.savedId)).toEqual(['pin', 'b', 'a'])
    expect(app().activeWorkspaceId).toBe(b.id)
    for (const w of [pin, b, a]) expect(w.focusedLeafId).toBe(collectLeaves(w.layout)[1].id)
    expect(collectLeaves(b.layout)[0]).toMatchObject({ terminalId: 'b', cwd: '/live' })
    await flushSavedWorkspaces()
    storage.setItem.mockClear()
    invoke.mockClear()
    app().moveWorkspace(a.id, pin.id)
    app().setActiveWorkspace(a.id)
    expect(storage.setItem.mock.calls.every(([key]) => key === SESSION_KEY || key === 'swarmterm-open-workspaces-v1')).toBe(true)
    storage.setItem.mockClear()
    app().setFocusedLeaf(collectLeaves(a.layout)[0].id)
    await flushSavedWorkspaces()
    expect(readSession(storage)).toEqual({ open: [{ id: 'a', focus: 0 }, { id: 'pin', focus: 1 }, { id: 'b', focus: 1 }], activeId: 'a' })
    expect(storage.setItem.mock.calls.every(([key]) => key === SESSION_KEY)).toBe(true)
    expect(invoke).not.toHaveBeenCalled()
    app().closeWorkspace(a.id)
    saved().forget('b')
    expect(readSession(storage)?.open.map(w => w.id)).toEqual(['pin'])
    expect(readSaved(storage).map(w => w.id)).toContain('a')
    expect(readSaved(storage).map(w => w.id)).not.toContain('b')
    saved().setRestorePreviousSession(false)
    app().closeWorkspace(pin.id)
    await flushSavedWorkspaces()
    expect(readSession(storage)).toBeNull()
    storage.setItem.mockImplementationOnce(() => { throw new Error('storage full') })
    saved().setRestorePreviousSession(true)
    expect(saved().notice).toContain('could not be saved')
    expect(saved().session).toBeNull()
    saved().setRestorePreviousSession(true)
    expect(readSession(storage)?.open).toEqual([])
    app().createWorkspace({ cwd: '/new', terminalCount: 1, agentIds: ['terminal'] })
    // A brand new workspace has no usable snapshot before the debounce.
    expect(readSession(storage)?.open).toEqual([])
    await flushSavedWorkspaces()
    const newId = readSession(storage)?.activeId
    expect(newId).toBeTruthy()
    expect(readSaved(storage).some(w => w.id === newId)).toBe(true)
  } finally {
    resume()
    dispose()
    vi.unstubAllGlobals()
  }
})
