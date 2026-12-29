import { afterEach, expect, it, vi } from 'vitest'
import { deploymentPlan, rememberOpen, verifyDeployment } from '@/lib/deployment-workspaces'
import { collectLeaves } from '@/lib/layout-tree'
import { autoOpenList, readSession, storeSaved, storeSession, SAVED_WORKSPACES_KEY, type SavedWorkspace } from '@/lib/saved-workspaces'
import { useAppStore } from './app-store'
import { useSavedWorkspacesStore, wireSavedWorkspaces } from './saved-workspaces-store'

vi.mock('@/lib/terminal-registry', () => ({ getTerminalSpawnId: (id: string) => 'live-' + id }))
const ids = [1, 2, 3].map(n => '11111111-1111-4111-8111-11111111111' + n)
const entries: SavedWorkspace[] = ids.map((terminalId, i) => ({
  id: 'tab-' + i, name: 'claude', cwd: 'C:/work', updatedAt: i, worktreeMode: false,
  ...(i === 0 && { autoOpen: 0 }),
  layout: { type: 'leaf', cwd: 'C:/work', agentId: 'codex', terminalId, shellId: 'default' },
}))
const live = ids.slice(0, 2).map(terminalId => ({ terminalId, spawnId: 'live-' + terminalId,
  cwd: 'C:/work', pid: 1, meta: { agentId: 'codex' } }))

function fixture() {
  const values = new Map([[SAVED_WORKSPACES_KEY, JSON.stringify({ version: 1, workspaces: entries })]])
  const localStorage = { getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, value: string) => values.set(k, value) } as unknown as Storage
  const invoke = vi.fn(async (command: string) => {
    if (command === 'deployment_request') return 'upgrade'
    if (command === 'terminal_host_detached') return live
    if (command === 'terminal_host_get_settings') return { enabled: true }
    if (command === 'inspect_saved_workspace') return { rootAvailable: true,
      panes: [{ directoryAvailable: true, sessionAvailable: true }] }
  })
  vi.stubGlobal('window', { localStorage, __TAURI_INTERNALS__: { invoke }, addEventListener: vi.fn(), removeEventListener: vi.fn() })
  return { localStorage, invoke }
}
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('upgrades a legacy installation with a pinned and unpinned live workspace without opening unrelated history', async () => {
  const { invoke, localStorage } = fixture()
  const dispose = wireSavedWorkspaces()
  try {
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('deployment_restored',
      { nonce: 'upgrade', workspaces: 2, panes: 2 }, undefined))
    const tabs = useAppStore.getState().workspaces
    expect(tabs.map(w => w.savedId)).toEqual(['tab-1', 'tab-0'])
    expect(tabs.map(w => collectLeaves(w.layout)[0].terminalId)).toEqual([ids[1], ids[0]])
    expect(readSession(localStorage)?.open.map(w => w.id)).toEqual(['tab-1', 'tab-0'])
    expect(autoOpenList(useSavedWorkspacesStore.getState().entries).map(w => w.id)).toEqual(['tab-0'])
    await useSavedWorkspacesStore.getState().openAutostart()
    expect(useAppStore.getState().workspaces).toHaveLength(2)
  } finally { dispose() }
})

it('preserves order and selection by ID even without a surviving shell', () => {
  const { localStorage } = fixture()
  rememberOpen(localStorage, [{ id: 'a', savedId: 'tab-2' }, { id: 'b', savedId: 'tab-0' }], 'b')
  const plan = deploymentPlan(localStorage, entries, [])
  expect(plan.list.map(w => w.id)).toEqual(['tab-2', 'tab-0'])
  expect(plan.active).toBe('tab-0')
  expect(plan.expected).toEqual([])
})

it('keeps deployment tabs above the history cap even with ordinary restore off', () => {
  const { localStorage } = fixture()
  const tabs = Array.from({ length: 28 }, (_, i) => ({ ...entries[2], id: String(i) }))
  storeSaved(localStorage, tabs)
  storeSession(localStorage, null)
  rememberOpen(localStorage, tabs.map(w => ({ id: w.id, savedId: w.id })), '1')
  useSavedWorkspacesStore.getState().hydrate()
  const saved = useSavedWorkspacesStore.getState()
  expect(saved.session).toBeNull()
  expect(deploymentPlan(localStorage, saved.entries, []).missing).toEqual([])
})

it('cannot acknowledge a hidden workspace, a missing snapshot or a replacement process', async () => {
  const { localStorage, invoke } = fixture()
  const plan = deploymentPlan(localStorage, entries, live)
  await expect(verifyDeployment('n', plan, () => new Map(), () => 'live')).rejects.toThrow('did not reopen')
  rememberOpen(localStorage, [{ id: 'gone', savedId: 'gone' }], 'gone')
  await expect(verifyDeployment('n', deploymentPlan(localStorage, entries, live), () => new Map(), () => 'live'))
    .rejects.toThrow('missing')
  vi.useFakeTimers()
  const mismatch = verifyDeployment('n', plan, () => new Map(ids.map((id, i) => ['tab-' + i, new Set([id])])), () => 'new')
  const failure = expect(mismatch).rejects.toThrow('did not reconnect')
  await vi.advanceTimersByTimeAsync(61000)
  await failure
  expect(invoke).not.toHaveBeenCalled()
})
