import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createStore, type StoreApi } from 'zustand/vanilla'
import {
  appStoreCreator,
  selectWorkspaceByTerminalId,
  selectFocusedTerminalId,
  type AppStore,
  type CreateWorkspaceConfig,
  type Workspace
} from './app-store'
import { collectLeaves, findLeaf, updateLeaf, type SplitNode } from '@/lib/layout-tree'
import { useAgentAccountsStore } from './agent-accounts-store'
import { useAccountPoolStore } from './account-pool-store'
import { usePendingSwitchStore } from './pending-switch-store'
import { toSaved } from '@/lib/saved-workspaces'
import { registerCloseGuard } from '@/lib/close-guard'

function freshStore(): StoreApi<AppStore> {
  return createStore<AppStore>()(appStoreCreator)
}

const SINGLE_TERMINAL: CreateWorkspaceConfig = {
  cwd: 'C:/work',
  terminalCount: 1,
  agentIds: ['terminal']
}

/** N plain-terminal panes — the agentIds a "create N panes" test wants. */
function panes(n: number): string[] {
  return Array.from({ length: n }, () => 'terminal')
}

/** A fresh store with one workspace already created from `config`. */
function storeWithWorkspace(config: CreateWorkspaceConfig = SINGLE_TERMINAL): StoreApi<AppStore> {
  const store = freshStore()
  store.getState().createWorkspace(config)
  return store
}

function activeWorkspace(store: StoreApi<AppStore>): Workspace {
  const s = store.getState()
  const ws = s.workspaces.find((w) => w.id === s.activeWorkspaceId)
  if (!ws) throw new Error('no active workspace')
  return ws
}

// --- initial state --------------------------------------------------------

describe('initial state', () => {
  it('starts with no workspaces', () => {
    expect(freshStore().getState().workspaces).toHaveLength(0)
  })

  it('has no active workspace', () => {
    expect(freshStore().getState().activeWorkspaceId).toBe('')
  })
})

// --- createWorkspace ------------------------------------------------------

describe('createWorkspace', () => {
  it('names the workspace after its folder', () => {
    const store = storeWithWorkspace()
    expect(store.getState().workspaces).toHaveLength(1)
    expect(store.getState().workspaces[0].name).toBe('work')
  })

  it('suffixes repeats of the same folder name', () => {
    const store = storeWithWorkspace()
    store.getState().createWorkspace(SINGLE_TERMINAL)
    expect(store.getState().workspaces.map((w) => w.name)).toEqual(['work', 'work (1)'])
  })

  it('falls back to "Workspace N" when no folder was picked', () => {
    const store = storeWithWorkspace({ ...SINGLE_TERMINAL, cwd: '' })
    expect(store.getState().workspaces[0].name).toBe('Workspace 1')
  })

  it('makes the new workspace active', () => {
    const store = storeWithWorkspace()
    expect(store.getState().activeWorkspaceId).toBe(store.getState().workspaces[0].id)
  })

  it('returns the exact background workspace and pane without dismissing Welcome', () => {
    const store = storeWithWorkspace()
    const original = activeWorkspace(store)
    store.getState().openWelcome()
    const created = store.getState().createWorkspace({ ...SINGLE_TERMINAL, background: true })
    const ws = store.getState().workspaces[1]
    expect(created).toEqual({ workspaceId: ws.id, paneId: collectLeaves(ws.layout)[0].id })
    expect(store.getState()).toMatchObject({ activeWorkspaceId: original.id, welcomeOpen: true, welcomeFocused: true })
  })

  it('stores the chosen working directory', () => {
    const store = storeWithWorkspace({ ...SINGLE_TERMINAL, cwd: 'D:/projects/app' })
    expect(activeWorkspace(store).cwd).toBe('D:/projects/app')
  })

  it('builds the requested number of terminal panes', () => {
    const store = storeWithWorkspace({ ...SINGLE_TERMINAL, terminalCount: 6, agentIds: panes(6) })
    expect(collectLeaves(activeWorkspace(store).layout)).toHaveLength(6)
  })

  it('focuses the first pane', () => {
    const store = storeWithWorkspace({ ...SINGLE_TERMINAL, terminalCount: 4, agentIds: panes(4) })
    const ws = activeWorkspace(store)
    expect(ws.focusedLeafId).toBe(collectLeaves(ws.layout)[0].id)
  })

  it('stamps each leaf with its agent id from the agentIds list', () => {
    const store = storeWithWorkspace({
      cwd: 'C:/work',
      terminalCount: 4,
      agentIds: ['claude-code', 'claude-code', 'codex', 'terminal']
    })
    const leaves = collectLeaves(activeWorkspace(store).layout)
    expect(leaves).toHaveLength(4)
    expect(leaves.map((l) => l.agentId)).toEqual([
      'claude-code',
      'claude-code',
      'codex',
      'terminal'
    ])
  })

  it('sets the agent id to terminal for the Terminal template', () => {
    const store = storeWithWorkspace({ ...SINGLE_TERMINAL, terminalCount: 2, agentIds: panes(2) })
    const leaves = collectLeaves(activeWorkspace(store).layout)
    expect(leaves.every((l) => l.agentId === 'terminal')).toBe(true)
  })

  it('falls back to terminal when agentIds shorter than pane count', () => {
    const store = storeWithWorkspace({
      cwd: 'C:/work',
      terminalCount: 4,
      agentIds: ['claude-code', 'claude-code']
    })
    const leaves = collectLeaves(activeWorkspace(store).layout)
    expect(leaves).toHaveLength(4)
    expect(leaves[0].agentId).toBe('claude-code')
    expect(leaves[1].agentId).toBe('claude-code')
    expect(leaves[2].agentId).toBe('terminal')
    expect(leaves[3].agentId).toBe('terminal')
  })

  it('gives each pane a distinct terminalId', () => {
    const store = storeWithWorkspace({ ...SINGLE_TERMINAL, terminalCount: 8, agentIds: panes(8) })
    const ids = collectLeaves(activeWorkspace(store).layout).map((l) => l.terminalId)
    expect(new Set(ids).size).toBe(8)
  })
})

// --- setActiveWorkspace ---------------------------------------------------

describe('setActiveWorkspace', () => {
  it('switches the active workspace', () => {
    const store = storeWithWorkspace()
    const firstId = store.getState().workspaces[0].id
    store.getState().createWorkspace(SINGLE_TERMINAL)
    store.getState().setActiveWorkspace(firstId)
    expect(store.getState().activeWorkspaceId).toBe(firstId)
  })
})

// --- renameWorkspace ------------------------------------------------------

describe('renameWorkspace', () => {
  it('updates the workspace name', () => {
    const store = storeWithWorkspace()
    store.getState().renameWorkspace(store.getState().workspaces[0].id, 'web')
    expect(store.getState().workspaces[0].name).toBe('web')
  })

  it('trims surrounding whitespace', () => {
    const store = storeWithWorkspace()
    store.getState().renameWorkspace(store.getState().workspaces[0].id, '  api  ')
    expect(store.getState().workspaces[0].name).toBe('api')
  })

  it('ignores an empty or whitespace-only name', () => {
    const store = storeWithWorkspace()
    store.getState().renameWorkspace(store.getState().workspaces[0].id, '   ')
    expect(store.getState().workspaces[0].name).toBe('work')
  })
})

it.each(['closeWorkspace', 'closePane'] as const)('%s rechecks consent after deferred desktop approval', async (action) => {
  const store = storeWithWorkspace()
  const workspace = activeWorkspace(store)
  const id = action === 'closePane' ? workspace.focusedLeafId : workspace.id
  let approve!: (ok: boolean) => void
  const off = registerCloseGuard(() => new Promise<boolean>((resolve) => { approve = resolve }))
  try {
    let active = true
    store.getState()[action](id, () => active)
    active = false
    approve(true)
    await Promise.resolve()
    expect(store.getState().workspaces).toEqual([workspace])
    active = true
    store.getState()[action](id, () => active)
    expect(store.getState().workspaces).toEqual([workspace])
    approve(true)
    await Promise.resolve()
    expect(store.getState().workspaces).toHaveLength(0)
  } finally {
    off()
  }
})

// --- closeWorkspace -------------------------------------------------------

describe('closeWorkspace', () => {
  it('removes a non-active workspace', () => {
    const store = storeWithWorkspace()
    const firstId = store.getState().workspaces[0].id
    store.getState().createWorkspace(SINGLE_TERMINAL)
    store.getState().closeWorkspace(firstId)
    expect(store.getState().workspaces).toHaveLength(1)
    expect(store.getState().workspaces[0].name).toBe('work (1)')
  })

  it('keeps the active workspace unchanged when closing another', () => {
    const store = storeWithWorkspace()
    const firstId = store.getState().workspaces[0].id
    store.getState().createWorkspace(SINGLE_TERMINAL)
    const activeBefore = store.getState().activeWorkspaceId
    store.getState().closeWorkspace(firstId)
    expect(store.getState().activeWorkspaceId).toBe(activeBefore)
  })

  it('moves the active marker when closing the active workspace', () => {
    const store = storeWithWorkspace()
    const firstId = store.getState().workspaces[0].id
    store.getState().createWorkspace(SINGLE_TERMINAL)
    const secondId = store.getState().activeWorkspaceId
    store.getState().closeWorkspace(secondId)
    expect(store.getState().workspaces).toHaveLength(1)
    expect(store.getState().activeWorkspaceId).toBe(firstId)
  })

  it('leaves no workspaces when the only workspace is closed', () => {
    const store = storeWithWorkspace()
    store.getState().closeWorkspace(activeWorkspace(store).id)
    expect(store.getState().workspaces).toHaveLength(0)
    expect(store.getState().activeWorkspaceId).toBe('')
  })
})

// --- moveWorkspace --------------------------------------------------------

describe('moveWorkspace', () => {
  function threeWorkspaces(): StoreApi<AppStore> {
    const store = storeWithWorkspace()
    store.getState().createWorkspace(SINGLE_TERMINAL)
    store.getState().createWorkspace(SINGLE_TERMINAL)
    return store
  }

  it('moves a workspace later in the list', () => {
    const store = threeWorkspaces()
    const [a, , c] = store.getState().workspaces
    store.getState().moveWorkspace(a.id, c.id)
    expect(store.getState().workspaces.map((w) => w.name)).toEqual([
      'work (1)',
      'work (2)',
      'work'
    ])
  })

  it('moves a workspace earlier in the list', () => {
    const store = threeWorkspaces()
    const [a, , c] = store.getState().workspaces
    store.getState().moveWorkspace(c.id, a.id)
    expect(store.getState().workspaces.map((w) => w.name)).toEqual([
      'work (2)',
      'work',
      'work (1)'
    ])
  })

  it('ignores a non-existent id', () => {
    const store = threeWorkspaces()
    const before = store.getState().workspaces.map((w) => w.id)
    store.getState().moveWorkspace('nope', before[0])
    expect(store.getState().workspaces.map((w) => w.id)).toEqual(before)
  })

  it('ignores a non-existent target id', () => {
    const store = threeWorkspaces()
    const before = store.getState().workspaces.map((w) => w.id)
    store.getState().moveWorkspace(before[0], 'nope')
    expect(store.getState().workspaces.map((w) => w.id)).toEqual(before)
  })

  it('is a no-op when source and target are the same', () => {
    const store = threeWorkspaces()
    const before = store.getState().workspaces.map((w) => w.id)
    store.getState().moveWorkspace(before[1], before[1])
    expect(store.getState().workspaces.map((w) => w.id)).toEqual(before)
  })

  it('does not change the active workspace', () => {
    const store = threeWorkspaces()
    const activeBefore = store.getState().activeWorkspaceId
    const [a, , c] = store.getState().workspaces
    store.getState().moveWorkspace(a.id, c.id)
    expect(store.getState().activeWorkspaceId).toBe(activeBefore)
  })
})

// --- handoffPane ----------------------------------------------------------

describe('handoffPane', () => {
  it('adds a new pane with the target agent, account and cwd and keeps the old one', () => {
    const store = storeWithWorkspace({ cwd: 'C:/work', terminalCount: 1, agentIds: ['claude-code'] })
    const original = collectLeaves(activeWorkspace(store).layout)[0]
    const terminalId = store.getState().handoffPane(original.id, { agentId: 'codex', accountId: 'acc1', cwd: 'C:/work/sub' })
    const leaves = collectLeaves(activeWorkspace(store).layout)
    expect(leaves).toHaveLength(2)
    expect(leaves[0]).toEqual(original)
    expect(leaves[1]).toMatchObject({ terminalId, agentId: 'codex', accountId: 'acc1', cwd: 'C:/work/sub' })
    expect(leaves[1].initialPrompt).toBeUndefined()
    expect(activeWorkspace(store).focusedLeafId).toBe(leaves[1].id)
  })

  it('returns undefined for an unknown leaf', () => {
    const store = storeWithWorkspace()
    expect(store.getState().handoffPane('nope', { agentId: 'codex', cwd: 'C:/x' })).toBeUndefined()
  })
})

// --- promptPane -----------------------------------------------------------

describe('promptPane', () => {
  it('splits the focused pane into an agent pane that starts with the prompt', () => {
    const store = storeWithWorkspace({ cwd: 'C:/work', terminalCount: 1, agentIds: ['claude-code'] })
    const original = collectLeaves(activeWorkspace(store).layout)[0]
    const terminalId = store.getState().promptPane({ agentId: 'codex', accountId: 'acc1', prompt: 'Run the tests' })
    const leaves = collectLeaves(activeWorkspace(store).layout)
    expect(leaves).toHaveLength(2)
    expect(leaves[0]).toEqual(original)
    expect(leaves[1]).toMatchObject({ terminalId, agentId: 'codex', accountId: 'acc1', initialPrompt: 'Run the tests' })
    expect(leaves[1].cwd).toBeUndefined()
    expect(activeWorkspace(store).focusedLeafId).toBe(leaves[1].id)
  })

  it('binds the new pane to a provisioned worktree', () => {
    const store = storeWithWorkspace({ cwd: 'C:/work', terminalCount: 1, agentIds: ['terminal'] })
    const id = store.getState().promptPane({ agentId: 'claude-code', prompt: 'x', worktree: { path: 'C:/work.worktrees/a', branch: 'swarm/a' } })
    expect(collectLeaves(activeWorkspace(store).layout).find((l) => l.terminalId === id)).toMatchObject({ cwd: 'C:/work.worktrees/a', worktreeBranch: 'swarm/a' })
  })

  it('returns undefined without a workspace', () => {
    const store = freshStore()
    expect(store.getState().promptPane({ agentId: 'codex', prompt: 'x' })).toBeUndefined()
  })
})

// --- splitPane ------------------------------------------------------------

describe('splitPane', () => {
  it('splits the focused pane into two', () => {
    const store = storeWithWorkspace()
    store.getState().splitPane(activeWorkspace(store).focusedLeafId, 'horizontal')
    expect(collectLeaves(activeWorkspace(store).layout)).toHaveLength(2)
  })

  it('focuses the newly created pane', () => {
    const store = storeWithWorkspace()
    const original = activeWorkspace(store).focusedLeafId
    store.getState().splitPane(original, 'vertical')
    expect(activeWorkspace(store).focusedLeafId).not.toBe(original)
  })

  it('records the split direction on the new split node', () => {
    const store = storeWithWorkspace()
    store.getState().splitPane(activeWorkspace(store).focusedLeafId, 'vertical')
    const layout = activeWorkspace(store).layout as SplitNode
    expect(layout.type).toBe('split')
    expect(layout.direction).toBe('vertical')
  })

  it('creates the split pane with no agent override (plain shell)', () => {
    const store = storeWithWorkspace({ cwd: 'C:/work', terminalCount: 1, agentIds: ['claude-code'] })
    const original = activeWorkspace(store).focusedLeafId
    store.getState().splitPane(original, 'horizontal')
    const created = collectLeaves(activeWorkspace(store).layout).find((l) => l.id !== original)
    expect(created?.agentId).toBeUndefined()
  })

  it.each(['codex', 'claude-code'])('resumes %s history in the new pane without replacing or focusing the source', agent => {
    const store = storeWithWorkspace()
    const { id, focusedLeafId: original, layout } = activeWorkspace(store)
    const source = collectLeaves(layout).find(p => p.id === original)
    const created = store.getState().splitPane(original, 'horizontal', agent, id, { accountId: 'original-profile' }, original, 'prior')
    const after = activeWorkspace(store)
    expect(after.focusedLeafId).toBe(original)
    expect(collectLeaves(after.layout).find(p => p.id === original)).toEqual(source)
    expect(collectLeaves(after.layout).find(p => p.id === created?.paneId)).toMatchObject({
      agentId: agent, accountId: 'original-profile', sessionId: 'prior', resumeSessionId: 'prior',
    })
  })

  it('starts the split pane with the given agent', () => {
    const store = storeWithWorkspace()
    const original = activeWorkspace(store).focusedLeafId
    store.getState().splitPane(original, 'horizontal', 'codex')
    const created = collectLeaves(activeWorkspace(store).layout).find((l) => l.id !== original)
    expect(created?.agentId).toBe('codex')
    expect(created?.cwd).toBeUndefined()
  })

  it("treats agent 'terminal' as a plain shell", () => {
    const store = storeWithWorkspace()
    const original = activeWorkspace(store).focusedLeafId
    store.getState().splitPane(original, 'horizontal', 'terminal')
    const created = collectLeaves(activeWorkspace(store).layout).find((l) => l.id !== original)
    expect(created?.agentId).toBeUndefined()
  })

  describe('account of a split pane', () => {
    const profiles = [
      { id: 'claude-a', agentId: 'claude-code' as const, name: 'A', configDir: 'C:/a' },
      { id: 'claude-b', agentId: 'claude-code' as const, name: 'B', configDir: 'C:/b' }
    ]
    beforeEach(() => useAgentAccountsStore.setState({ accounts: profiles }))
    afterEach(() => useAgentAccountsStore.setState({ accounts: [] }))
    const splitAccount = (store: ReturnType<typeof storeWithWorkspace>): string | undefined => {
      const ws = activeWorkspace(store)
      store.getState().splitPane(ws.focusedLeafId, 'horizontal', 'claude-code')
      return findLeaf(activeWorkspace(store).layout, activeWorkspace(store).focusedLeafId)?.accountId
    }

    it('uses the workspace fixed account', () => {
      const store = storeWithWorkspace({ cwd: 'C:/w', terminalCount: 1, agentIds: ['claude-code'], accountSelections: { 'claude-code': { mode: 'fixed', accountId: 'claude-b' } } })
      expect(splitAccount(store)).toBe('claude-b')
    })

    it("inherits the source pane's account without a workspace choice", () => {
      const store = storeWithWorkspace({ cwd: 'C:/w', terminalCount: 1, agentIds: ['claude-code'], accountIds: ['claude-a'] })
      expect(splitAccount(store)).toBe('claude-a')
    })

    it('keeps desktop focus and distinguishes inherited, explicit Default and named profiles', () => {
      const store = storeWithWorkspace({
        ...SINGLE_TERMINAL, agentIds: ['claude-code'], accountIds: ['claude-a'], poolIds: ['source-pool'],
      })
      const { id, focusedLeafId } = activeWorkspace(store)
      store.getState().toggleZoom(focusedLeafId)
      const split = (profile?: { accountId?: string; poolId?: string }) => {
        const created = store.getState().splitPane(focusedLeafId, 'horizontal', 'claude-code', id, profile)
        const ws = store.getState().workspaces.find(w => w.id === id)!
        expect(created?.workspaceId).toBe(id)
        expect(created?.paneId).not.toBe(focusedLeafId)
        expect(ws.focusedLeafId).toBe(focusedLeafId)
        expect(ws.zoomedLeafId).toBeUndefined() // Hidden panes cannot start a PTY until mounted.
        const leaf = findLeaf(ws.layout, created!.paneId)!
        return [leaf.accountId, leaf.poolId]
      }
      expect(split({})).toEqual([undefined, undefined])
      expect(split()).toEqual(['claude-a', 'source-pool'])
      expect(split({ accountId: 'claude-b', poolId: 'chosen' })).toEqual(['claude-b', 'chosen'])
      expect(split({ poolId: 'default-pool' })).toEqual([undefined, 'default-pool'])
      store.getState().createWorkspace(SINGLE_TERMINAL)
      const foreground = activeWorkspace(store)
      expect(split({ accountId: 'claude-b' })).toEqual(['claude-b', undefined])
      expect(activeWorkspace(store)).toBe(foreground)
      expect(store.getState().splitPane(focusedLeafId, 'horizontal', 'claude-code', foreground.id)).toBeUndefined()
    })

    it('can divide another pane while the account comes from the given one', () => {
      const store = storeWithWorkspace({ ...SINGLE_TERMINAL, agentIds: ['claude-code'], accountIds: ['claude-a'] })
      const { id, focusedLeafId } = activeWorkspace(store)
      const other = store.getState().splitPane(focusedLeafId, 'horizontal', undefined, id, {})!
      const created = store.getState().splitPane(focusedLeafId, 'vertical', 'claude-code', id, undefined, other.paneId)!
      const { layout } = store.getState().workspaces.find(w => w.id === id)!
      expect(findLeaf(layout, created.paneId)?.accountId).toBe('claude-a')
      expect(layout).toMatchObject({ direction: 'horizontal', children: [
        { id: focusedLeafId }, { direction: 'vertical', children: [{ id: other.paneId }, { id: created.paneId }] },
      ] })
      expect(store.getState().splitPane(focusedLeafId, 'vertical', 'claude-code', id, undefined, 'gone')).toBeUndefined()
    })

    it('an explicit Default also bypasses the workspace fixed profile', () => {
      const store = storeWithWorkspace({
        ...SINGLE_TERMINAL, accountSelections: { 'claude-code': { mode: 'fixed', accountId: 'claude-b' } },
      })
      const { id, focusedLeafId } = activeWorkspace(store)
      const created = store.getState().splitPane(focusedLeafId, 'horizontal', 'claude-code', id, {})!
      const leaf = findLeaf(activeWorkspace(store).layout, created.paneId)!
      expect(leaf.accountId).toBeUndefined()
      expect(leaf.poolId).toBeUndefined()
    })
  })
})

// --- workspace default agent ---------------------------------------------

describe('workspace default agent', () => {
  it('is taken from the create config', () => {
    const store = storeWithWorkspace({ ...SINGLE_TERMINAL, defaultAgentId: 'claude-code' })
    expect(activeWorkspace(store).defaultAgentId).toBe('claude-code')
  })

  it('is absent unless configured', () => {
    expect(activeWorkspace(storeWithWorkspace()).defaultAgentId).toBeUndefined()
  })

  it('can be set and cleared', () => {
    const store = storeWithWorkspace()
    const id = activeWorkspace(store).id
    store.getState().setWorkspaceDefaultAgent(id, 'codex')
    expect(activeWorkspace(store).defaultAgentId).toBe('codex')
    store.getState().setWorkspaceDefaultAgent(id, undefined)
    expect('defaultAgentId' in activeWorkspace(store)).toBe(false)
  })
})

// --- closePane ------------------------------------------------------------

describe('closePane', () => {
  it('removes a pane and collapses the tree', () => {
    const store = storeWithWorkspace()
    store.getState().splitPane(activeWorkspace(store).focusedLeafId, 'horizontal')
    const leaves = collectLeaves(activeWorkspace(store).layout)
    store.getState().closePane(leaves[0].id)
    expect(collectLeaves(activeWorkspace(store).layout)).toHaveLength(1)
  })

  it('moves focus to a surviving pane when the focused pane is closed', () => {
    const store = storeWithWorkspace()
    store.getState().splitPane(activeWorkspace(store).focusedLeafId, 'horizontal')
    const focused = activeWorkspace(store).focusedLeafId
    store.getState().closePane(focused)
    const ws = activeWorkspace(store)
    expect(ws.focusedLeafId).not.toBe(focused)
    expect(collectLeaves(ws.layout).some((l) => l.id === ws.focusedLeafId)).toBe(true)
  })

  it('closes the workspace when its last pane is closed', () => {
    const store = storeWithWorkspace()
    store.getState().createWorkspace(SINGLE_TERMINAL)
    const secondId = store.getState().activeWorkspaceId
    store.getState().closePane(activeWorkspace(store).focusedLeafId)
    expect(store.getState().workspaces.some((w) => w.id === secondId)).toBe(false)
    expect(store.getState().workspaces).toHaveLength(1)
  })

  it('leaves no workspaces when the last pane of the only workspace is closed', () => {
    const store = storeWithWorkspace()
    store.getState().closePane(activeWorkspace(store).focusedLeafId)
    expect(store.getState().workspaces).toHaveLength(0)
  })
})

// --- pane drawer ----------------------------------------------------------

describe('pane drawer', () => {
  function threePanes(): StoreApi<AppStore> {
    return storeWithWorkspace({ cwd: 'C:/work', terminalCount: 3, agentIds: panes(3) })
  }

  it('parks a pane without removing it from the layout and moves focus on', () => {
    const store = threePanes()
    const before = activeWorkspace(store).layout
    const [a, b] = collectLeaves(before)
    store.getState().setFocusedLeaf(a.id)
    store.getState().drawerPane(a.id)
    const ws = activeWorkspace(store)
    expect(ws.layout).toBe(before)
    expect(ws.drawerLeafIds).toEqual([a.id])
    expect(ws.focusedLeafId).toBe(b.id)
  })

  it('restores into the original slot, focused', () => {
    const store = threePanes()
    const [, b] = collectLeaves(activeWorkspace(store).layout)
    store.getState().drawerPane(b.id)
    store.getState().restorePane(b.id)
    const ws = activeWorkspace(store)
    expect(ws.drawerLeafIds).toEqual([])
    expect(ws.focusedLeafId).toBe(b.id)
    expect(collectLeaves(ws.layout)[1].id).toBe(b.id)
  })

  it('restores from another workspace by activating it', () => {
    const store = threePanes()
    const firstId = store.getState().activeWorkspaceId
    const [a] = collectLeaves(activeWorkspace(store).layout)
    store.getState().drawerPane(a.id)
    store.getState().createWorkspace(SINGLE_TERMINAL)
    store.getState().restorePane(a.id)
    expect(store.getState().activeWorkspaceId).toBe(firstId)
    expect(activeWorkspace(store).focusedLeafId).toBe(a.id)
  })

  it('setFocusedLeaf on a drawered pane restores it', () => {
    const store = threePanes()
    const [a] = collectLeaves(activeWorkspace(store).layout)
    store.getState().drawerPane(a.id)
    store.getState().setFocusedLeaf(a.id)
    expect(activeWorkspace(store).drawerLeafIds).toEqual([])
    expect(activeWorkspace(store).focusedLeafId).toBe(a.id)
  })

  it('keeps focus on the last leaf when every pane is drawered, but nothing counts as focused', () => {
    const store = storeWithWorkspace()
    const only = activeWorkspace(store).focusedLeafId
    expect(selectFocusedTerminalId(store.getState())).toBeDefined()
    store.getState().drawerPane(only)
    expect(store.getState().workspaces).toHaveLength(1)
    expect(activeWorkspace(store).focusedLeafId).toBe(only)
    expect(selectFocusedTerminalId(store.getState())).toBeUndefined()
  })

  it('ends a zoom on the parked pane and drops it from broadcast', () => {
    const store = threePanes()
    const [a] = collectLeaves(activeWorkspace(store).layout)
    store.getState().toggleZoom(a.id)
    store.getState().toggleBroadcast()
    store.getState().drawerPane(a.id)
    const ws = activeWorkspace(store)
    expect(ws.zoomedLeafId).toBeUndefined()
    expect(ws.broadcastLeafIds).not.toContain(a.id)
  })

  it('ignores zoom, split and broadcast membership on a drawered pane', () => {
    const store = threePanes()
    const [a] = collectLeaves(activeWorkspace(store).layout)
    store.getState().drawerPane(a.id)
    store.getState().toggleZoom(a.id)
    store.getState().splitPane(a.id, 'horizontal')
    store.getState().toggleBroadcastMember(a.id)
    store.getState().selectAllBroadcast()
    const ws = activeWorkspace(store)
    expect(ws.zoomedLeafId).toBeUndefined()
    expect(collectLeaves(ws.layout)).toHaveLength(3)
    expect(ws.broadcastLeafIds).not.toContain(a.id)
  })

  it('closing a pane prunes stale drawer ids and focuses a visible survivor', () => {
    const store = threePanes()
    const [a, b, c] = collectLeaves(activeWorkspace(store).layout)
    store.getState().drawerPane(a.id)
    store.getState().closePane(a.id)
    expect(activeWorkspace(store).drawerLeafIds).toEqual([])
    store.getState().drawerPane(b.id)
    store.getState().setFocusedLeaf(c.id)
    store.getState().closePane(c.id)
    // Only the drawered b survives: focus falls back to it, workspace stays.
    expect(activeWorkspace(store).focusedLeafId).toBe(b.id)
  })
})

// --- resizeSplitNode ------------------------------------------------------

describe('resizeSplitNode', () => {
  it('updates the sizes of a split node', () => {
    const store = storeWithWorkspace()
    store.getState().splitPane(activeWorkspace(store).focusedLeafId, 'horizontal')
    const layout = activeWorkspace(store).layout as SplitNode
    store.getState().resizeSplitNode(layout.id, [30, 70])
    expect((activeWorkspace(store).layout as SplitNode).sizes).toEqual([30, 70])
  })
})

// --- equalizeSplitNode ---------------------------------------------------

describe('equalizeSplitNode', () => {
  it('evens out a resized split', () => {
    const store = storeWithWorkspace()
    store.getState().splitPane(activeWorkspace(store).focusedLeafId, 'horizontal')
    const layout = activeWorkspace(store).layout as SplitNode
    store.getState().resizeSplitNode(layout.id, [30, 70])
    store.getState().equalizeSplitNode(layout.id)
    expect((activeWorkspace(store).layout as SplitNode).sizes).toEqual([50, 50])
  })
})

// --- tidyLayout -----------------------------------------------------------

describe('tidyLayout', () => {
  /** [A | [B | C]] built the way a user would: split A, then split the new pane. */
  function lopsidedRow(): StoreApi<AppStore> {
    const store = storeWithWorkspace()
    store.getState().splitPane(activeWorkspace(store).focusedLeafId, 'horizontal')
    store.getState().splitPane(activeWorkspace(store).focusedLeafId, 'horizontal')
    return store
  }

  it('gives every pane of a lopsided row an equal share', () => {
    const store = lopsidedRow()
    const before = activeWorkspace(store)
    expect((before.layout as SplitNode).sizes).toEqual([50, 50])
    store.getState().tidyLayout(before.id)
    const outer = activeWorkspace(store).layout as SplitNode
    expect(outer.sizes[0]).toBeCloseTo(100 / 3, 6)
    expect((outer.children[1] as SplitNode).sizes).toEqual([50, 50])
  })

  it('keeps panes, focus and split ids as they were', () => {
    const store = lopsidedRow()
    const before = activeWorkspace(store)
    store.getState().tidyLayout(before.id)
    const after = activeWorkspace(store)
    expect(collectLeaves(after.layout)).toEqual(collectLeaves(before.layout))
    expect(after.layout.id).toBe(before.layout.id)
    expect(after.focusedLeafId).toBe(before.focusedLeafId)
  })

  it('tidies the workspace it is given, not the active one', () => {
    const store = lopsidedRow()
    const first = activeWorkspace(store)
    store.getState().createWorkspace(SINGLE_TERMINAL)
    store.getState().tidyLayout(first.id)
    const tidied = store.getState().workspaces.find((w) => w.id === first.id)!
    expect((tidied.layout as SplitNode).sizes[0]).toBeCloseTo(100 / 3, 6)
  })

  it('does not count drawered or floating panes', () => {
    const store = lopsidedRow()
    const ws = activeWorkspace(store)
    const [a, b, c] = collectLeaves(ws.layout)
    store.getState().drawerPane(b.id)
    store.getState().floatPane(c.id)
    store.getState().tidyLayout(ws.id)
    // Only A is left in the split view, and the inner split keeps what it had.
    const outer = activeWorkspace(store).layout as SplitNode
    expect(outer.children[0]).toEqual(a)
    expect(outer.sizes).toEqual([50, 50])
  })

  it('ends a zoom so the result is visible', () => {
    const store = lopsidedRow()
    const ws = activeWorkspace(store)
    store.getState().toggleZoom(ws.focusedLeafId)
    expect(activeWorkspace(store).zoomedLeafId).toBeDefined()
    store.getState().tidyLayout(ws.id)
    expect(activeWorkspace(store).zoomedLeafId).toBeUndefined()
  })

  it('changes nothing for a lone pane or an already tidy layout', () => {
    const single = storeWithWorkspace()
    const before = single.getState().workspaces
    single.getState().tidyLayout(activeWorkspace(single).id)
    expect(single.getState().workspaces).toBe(before)

    const store = lopsidedRow()
    store.getState().tidyLayout(activeWorkspace(store).id)
    const tidy = store.getState().workspaces
    store.getState().tidyLayout(activeWorkspace(store).id)
    expect(store.getState().workspaces).toBe(tidy)
  })

  it('ignores an unknown workspace', () => {
    const store = lopsidedRow()
    const before = store.getState().workspaces
    store.getState().tidyLayout('nope')
    expect(store.getState().workspaces).toBe(before)
  })
})

// --- pane overrides -------------------------------------------------------

describe('setPaneAgent', () => {
  it('sets the agent id on the targeted leaf', () => {
    const store = storeWithWorkspace()
    const leafId = activeWorkspace(store).focusedLeafId
    store.getState().setPaneAgent(leafId, 'codex')
    const leaf = collectLeaves(activeWorkspace(store).layout).find((l) => l.id === leafId)
    expect(leaf?.agentId).toBe('codex')
  })

  it('drops the account and the pool of the previous agent (SWA-112)', () => {
    const store = storeWithWorkspace()
    const leafId = activeWorkspace(store).focusedLeafId
    store.getState().setPaneAgent(leafId, 'claude-code')
    store.setState((s) => ({ workspaces: s.workspaces.map((w) => ({ ...w, layout: updateLeaf(w.layout, leafId, { accountId: 'a', poolId: 'p' }) })) }))
    store.getState().setPaneAgent(leafId, 'codex')
    const leaf = collectLeaves(activeWorkspace(store).layout).find((l) => l.id === leafId)
    expect(leaf).toMatchObject({ agentId: 'codex', accountId: undefined, poolId: undefined })
  })
})

describe('setPanePool (SWA-116)', () => {
  beforeEach(() => useAccountPoolStore.setState({ loaded: true, error: null }))
  const B = '22222222-2222-4222-8222-222222222222'
  const pool = (members: (string | null)[]) => ({ id: 'p1', name: 'Work', provider: 'claude-code' as const, members, threshold: 90, whenExhausted: 'resume' as const })
  beforeEach(() => useAgentAccountsStore.setState({ accounts: [{ id: B, agentId: 'claude-code', name: 'B', configDir: 'C:/b' }] }))
  afterEach(() => {
    useAgentAccountsStore.setState({ accounts: [] })
    useAccountPoolStore.setState({ pools: [] })
  })
  const claudePane = () => {
    const store = storeWithWorkspace()
    const leafId = activeWorkspace(store).focusedLeafId
    store.getState().setPaneAgent(leafId, 'claude-code')
    return { store, leafId, leaf: () => collectLeaves(activeWorkspace(store).layout).find((l) => l.id === leafId) }
  }

  it('only sets the pool when the current account is a member', () => {
    useAccountPoolStore.setState({ pools: [pool([B, null])] })
    const { store, leafId, leaf } = claudePane()
    expect(store.getState().setPanePool(leafId, 'p1')).toEqual({ joined: true })
    expect(leaf()).toMatchObject({ poolId: 'p1', accountId: undefined })
  })

  it('rejects a changed Remote destination before joining the pool', () => {
    useAccountPoolStore.setState({ pools: [pool([B])] })
    const { store, leafId, leaf } = claudePane()
    expect(store.getState().setPanePool(leafId, 'p1', 'other')).toEqual({ joined: false })
    expect(leaf()?.poolId).toBeUndefined()
    expect(store.getState().setPanePool(leafId, 'p1', B)).toEqual({ joined: true, switchTo: { accountId: B } })
  })

  it('keeps the pool of an unproven pane when joining another would need a switch', () => {
    useAccountPoolStore.setState({ pools: [pool([null]), { ...pool([B]), id: 'p2' }] })
    const { store, leafId, leaf } = claudePane()
    store.getState().setPanePool(leafId, 'p1')
    store.setState(s => ({ workspaces: s.workspaces.map(w => ({ ...w, layout: updateLeaf(w.layout, leafId, { unverifiedSession: true }) })) }))
    expect(store.getState().setPanePool(leafId, 'p2')).toEqual({ joined: false })
    expect(leaf()?.poolId).toBe('p1')
  })

  it('names the start account when the current one is outside the pool', () => {
    useAccountPoolStore.setState({ pools: [pool([B])] })
    const { store, leafId, leaf } = claudePane()
    expect(store.getState().setPanePool(leafId, 'p1')).toEqual({ joined: true, switchTo: { accountId: B } })
    // The account itself only changes through the queued switch.
    expect(leaf()).toMatchObject({ poolId: 'p1', accountId: undefined })
  })

  it('does not send an existing conversation to a blocked fallback account', () => {
    useAccountPoolStore.setState({ pools: [pool([B])], blocks: { [B]: Date.now() + 60_000 } })
    try {
      const { store, leafId, leaf } = claudePane()
      expect(store.getState().setPanePool(leafId, 'p1')).toEqual({ joined: false })
      expect(leaf()?.poolId).toBeUndefined()
    } finally { useAccountPoolStore.setState({ blocks: {} }) }
  })

  it('leaving a pool drops its provisional join too', () => {
    useAccountPoolStore.setState({ pools: [pool([B])] })
    const { store, leafId, leaf } = claudePane()
    const terminalId = leaf()!.terminalId
    store.getState().setPanePool(leafId, 'p1')
    usePendingSwitchStore.getState().queue({ terminalId, leafId, agentId: 'claude-code', sessionId: 's',
      generation: 1, from: undefined, to: B, source: 'user', joinPoolId: 'p1', queuedAt: 0 }, 'draft')
    store.getState().setPanePool(leafId, undefined)
    expect(usePendingSwitchStore.getState().byId[terminalId]).toBeUndefined()
  })

  it('reaches a pane in any of n workspaces, whichever one is active', () => {
    useAccountPoolStore.setState({ pools: [pool([null])] })
    const store = freshStore()
    const leafIds: string[] = []
    for (let i = 0; i < 3; i++) {
      store.getState().createWorkspace(SINGLE_TERMINAL)
      const leafId = activeWorkspace(store).focusedLeafId
      store.getState().setPaneAgent(leafId, 'claude-code')
      leafIds.push(leafId)
    }
    const poolOf = (leafId: string) =>
      store.getState().workspaces.flatMap((w) => collectLeaves(w.layout)).find((l) => l.id === leafId)?.poolId
    // The last workspace stays active, so the first two are reached from outside.
    for (const leafId of leafIds) {
      expect(store.getState().setPanePool(leafId, 'p1')).toEqual({ joined: true })
      expect(poolOf(leafId)).toBe('p1')
    }
    for (const leafId of leafIds) {
      expect(store.getState().setPanePool(leafId, undefined)).toEqual({ joined: true })
      expect(poolOf(leafId)).toBeUndefined()
    }
  })

  it('leaves the pool, refuses unknown pools and other agents', () => {
    useAccountPoolStore.setState({ pools: [pool([null])] })
    const { store, leafId, leaf } = claudePane()
    store.getState().setPanePool(leafId, 'p1')
    expect(store.getState().setPanePool(leafId, undefined)).toEqual({ joined: true })
    expect(leaf()?.poolId).toBeUndefined()
    expect(store.getState().setPanePool(leafId, 'gone')).toEqual({ joined: false })
    store.getState().setPaneAgent(leafId, 'codex')
    expect(store.getState().setPanePool(leafId, 'p1')).toEqual({ joined: false })
    expect(leaf()?.poolId).toBeUndefined()
  })

  it('drops a queued POOL switch at once when the pane leaves or changes its pool, never a user pick', () => {
    useAccountPoolStore.setState({ pools: [pool([null, B]), { ...pool([null, B]), id: 'p2' }] })
    const { store, leafId, leaf } = claudePane()
    const terminalId = leaf()!.terminalId
    const queued = (source: 'pool' | 'user') =>
      usePendingSwitchStore.getState().queue({ terminalId, leafId, agentId: 'claude-code', sessionId: 's', generation: 1, from: undefined, to: B, source, queuedAt: 0 }, null)
    try {
      store.getState().setPanePool(leafId, 'p1')
      queued('pool')
      store.getState().setPanePool(leafId, undefined)
      expect(usePendingSwitchStore.getState().byId[terminalId]).toBeUndefined()
      store.getState().setPanePool(leafId, 'p1')
      queued('pool')
      store.getState().setPanePool(leafId, 'p2')
      expect(usePendingSwitchStore.getState().byId[terminalId]).toBeUndefined()
      queued('user')
      store.getState().setPanePool(leafId, undefined)
      expect(usePendingSwitchStore.getState().byId[terminalId]?.source).toBe('user')
    } finally {
      usePendingSwitchStore.getState().drop(terminalId)
    }
  })
})

describe('seedPaneLaunchMode', () => {
  it('pins the mode without triggering a continue respawn', () => {
    const store = storeWithWorkspace()
    const leafId = activeWorkspace(store).focusedLeafId
    store.getState().setPaneAgent(leafId, 'claude-code')
    store.getState().seedPaneLaunchMode(leafId, 'bypass')
    const leaf = collectLeaves(activeWorkspace(store).layout).find((l) => l.id === leafId)
    expect(leaf?.launchMode).toBe('bypass')
    expect(leaf?.continueSession).toBeUndefined()
  })

  it('never overwrites a mode the pane already has', () => {
    const store = storeWithWorkspace()
    const leafId = activeWorkspace(store).focusedLeafId
    store.getState().setPaneAgent(leafId, 'claude-code')
    store.getState().seedPaneLaunchMode(leafId, 'plan')
    store.getState().seedPaneLaunchMode(leafId, 'bypass')
    const leaf = collectLeaves(activeWorkspace(store).layout).find((l) => l.id === leafId)
    expect(leaf?.launchMode).toBe('plan')
  })
})

describe('setPaneLaunchMode', () => {
  it('sets the mode and continues the latest session', () => {
    const store = storeWithWorkspace()
    const leafId = activeWorkspace(store).focusedLeafId
    store.getState().setPaneAgent(leafId, 'codex')
    store.getState().setPaneLaunchMode(leafId, 'yolo')
    const leaf = collectLeaves(activeWorkspace(store).layout).find((l) => l.id === leafId)
    expect(leaf?.launchMode).toBe('yolo')
    expect(leaf?.continueSession).toBe('last')
  })

  it('resumes a specific session in a background pane without moving focus or changing mode', () => {
    const store = storeWithWorkspace()
    const { id, focusedLeafId } = activeWorkspace(store)
    const sid = '01a50c20-b435-7012-a900-1a944890c006'
    store.getState().setPaneAgent(focusedLeafId, 'codex')
    store.getState().setPaneLaunchMode(focusedLeafId, 'safe')
    store.getState().createWorkspace({ cwd: 'other', terminalCount: 1, agentIds: ['codex'] })
    const active = activeWorkspace(store).id
    expect(active).not.toBe(id)
    store.getState().resumePaneSession(id, focusedLeafId, sid)
    expect(activeWorkspace(store).id).toBe(active)
    const w = store.getState().workspaces.find(row => row.id === id)!
    const pane = collectLeaves(w.layout).find(p => p.id === focusedLeafId)
    expect(pane).toMatchObject({ agentId: 'codex', launchMode: 'safe', resumeSessionId: sid, sessionId: sid })
    expect(pane?.continueSession).toBeUndefined()
  })

  it('pickPaneSession opens the CLI picker and keeps the mode', () => {
    const store = storeWithWorkspace()
    const leafId = activeWorkspace(store).focusedLeafId
    store.getState().setPaneAgent(leafId, 'codex')
    store.getState().setPaneLaunchMode(leafId, 'safe')
    store.getState().pickPaneSession(leafId)
    const leaf = collectLeaves(activeWorkspace(store).layout).find((l) => l.id === leafId)
    expect(leaf?.continueSession).toBe('pick')
    expect(leaf?.launchMode).toBe('safe')
  })

  it('is reset by an agent switch', () => {
    const store = storeWithWorkspace()
    const leafId = activeWorkspace(store).focusedLeafId
    store.getState().setPaneAgent(leafId, 'codex')
    store.getState().setPaneLaunchMode(leafId, 'safe')
    store.getState().setPaneAgent(leafId, 'claude-code')
    const leaf = collectLeaves(activeWorkspace(store).layout).find((l) => l.id === leafId)
    expect(leaf?.launchMode).toBeUndefined()
    expect(leaf?.continueSession).toBeUndefined()
  })
})

describe('setPaneCwd', () => {
  it('sets a per-pane cwd override', () => {
    const store = storeWithWorkspace()
    const leafId = activeWorkspace(store).focusedLeafId
    store.getState().setPaneCwd(leafId, 'D:/elsewhere')
    const leaf = collectLeaves(activeWorkspace(store).layout).find((l) => l.id === leafId)
    expect(leaf?.cwd).toBe('D:/elsewhere')
  })

  it('clears the override when passed undefined', () => {
    const store = storeWithWorkspace()
    const leafId = activeWorkspace(store).focusedLeafId
    store.getState().setPaneCwd(leafId, 'D:/elsewhere')
    store.getState().setPaneCwd(leafId, undefined)
    const leaf = collectLeaves(activeWorkspace(store).layout).find((l) => l.id === leafId)
    expect(leaf?.cwd).toBeUndefined()
  })
})

describe('setPaneShell', () => {
  it('sets a per-pane shell override', () => {
    const store = storeWithWorkspace()
    const leafId = activeWorkspace(store).focusedLeafId
    store.getState().setPaneShell(leafId, 'wsl')
    const leaf = collectLeaves(activeWorkspace(store).layout).find((l) => l.id === leafId)
    expect(leaf?.shellId).toBe('wsl')
  })
})

// --- welcome state --------------------------------------------------------

describe('welcome state', () => {
  it('starts open and focused', () => {
    const s = freshStore().getState()
    expect(s.welcomeOpen).toBe(true)
    expect(s.welcomeFocused).toBe(true)
  })

  it('openWelcome opens and focuses it', () => {
    const store = storeWithWorkspace() // creating a workspace closes welcome
    store.getState().openWelcome()
    expect(store.getState().welcomeOpen).toBe(true)
    expect(store.getState().welcomeFocused).toBe(true)
  })

  it('closeWelcome closes and unfocuses it', () => {
    const store = freshStore()
    store.getState().closeWelcome()
    expect(store.getState().welcomeOpen).toBe(false)
    expect(store.getState().welcomeFocused).toBe(false)
  })

  it('focusWelcome focuses it', () => {
    const store = storeWithWorkspace()
    store.getState().focusWelcome()
    expect(store.getState().welcomeFocused).toBe(true)
  })

  it('creating a workspace closes welcome', () => {
    const store = storeWithWorkspace()
    expect(store.getState().welcomeOpen).toBe(false)
    expect(store.getState().welcomeFocused).toBe(false)
  })

  it('switching to a workspace unfocuses welcome', () => {
    const store = storeWithWorkspace()
    const id = store.getState().workspaces[0].id
    store.getState().focusWelcome()
    store.getState().setActiveWorkspace(id)
    expect(store.getState().welcomeFocused).toBe(false)
  })

  it('closing the only workspace reopens welcome', () => {
    const store = storeWithWorkspace()
    store.getState().closeWorkspace(store.getState().workspaces[0].id)
    expect(store.getState().welcomeOpen).toBe(true)
    expect(store.getState().welcomeFocused).toBe(true)
  })
})

// --- broadcast ------------------------------------------------------------

describe('broadcast group', () => {
  it('a new workspace starts with broadcast off and an empty group', () => {
    const store = storeWithWorkspace({ ...SINGLE_TERMINAL, terminalCount: 4, agentIds: panes(4) })
    const ws = activeWorkspace(store)
    expect(ws.broadcastActive).toBe(false)
    expect(ws.broadcastLeafIds).toEqual([])
  })

  it('toggleBroadcast turns on and selects every pane', () => {
    const store = storeWithWorkspace({ ...SINGLE_TERMINAL, terminalCount: 4, agentIds: panes(4) })
    store.getState().toggleBroadcast()
    const ws = activeWorkspace(store)
    const all = collectLeaves(ws.layout).map((l) => l.id)
    expect(ws.broadcastActive).toBe(true)
    expect([...ws.broadcastLeafIds].sort()).toEqual([...all].sort())
  })

  it('toggleBroadcast again turns off and clears the group', () => {
    const store = storeWithWorkspace({ ...SINGLE_TERMINAL, terminalCount: 4, agentIds: panes(4) })
    store.getState().toggleBroadcast()
    store.getState().toggleBroadcast()
    const ws = activeWorkspace(store)
    expect(ws.broadcastActive).toBe(false)
    expect(ws.broadcastLeafIds).toEqual([])
  })

  it('toggleBroadcastMember removes a member that is present', () => {
    const store = storeWithWorkspace({ ...SINGLE_TERMINAL, terminalCount: 4, agentIds: panes(4) })
    store.getState().toggleBroadcast() // selects all
    const target = collectLeaves(activeWorkspace(store).layout)[0].id
    store.getState().toggleBroadcastMember(target)
    expect(activeWorkspace(store).broadcastLeafIds).not.toContain(target)
  })

  it('toggleBroadcastMember adds a member that is absent', () => {
    const store = storeWithWorkspace({ ...SINGLE_TERMINAL, terminalCount: 4, agentIds: panes(4) })
    store.getState().toggleBroadcast()
    const target = collectLeaves(activeWorkspace(store).layout)[0].id
    store.getState().toggleBroadcastMember(target) // remove
    store.getState().toggleBroadcastMember(target) // add back
    expect(activeWorkspace(store).broadcastLeafIds).toContain(target)
  })

  it('toggleBroadcastMember adds a member even while broadcast mode is off', () => {
    const store = storeWithWorkspace({ ...SINGLE_TERMINAL, terminalCount: 4, agentIds: panes(4) })
    const target = collectLeaves(activeWorkspace(store).layout)[0].id
    // Mode is off (never toggled on). Editing the group is still allowed.
    store.getState().toggleBroadcastMember(target)
    expect(activeWorkspace(store).broadcastActive).toBe(false)
    expect(activeWorkspace(store).broadcastLeafIds).toEqual([target])
  })

  it('toggleBroadcastMember ignores an unknown leaf id', () => {
    const store = storeWithWorkspace({ ...SINGLE_TERMINAL, terminalCount: 2, agentIds: panes(2) })
    store.getState().toggleBroadcast()
    const before = activeWorkspace(store).broadcastLeafIds.length
    store.getState().toggleBroadcastMember('nope')
    expect(activeWorkspace(store).broadcastLeafIds).toHaveLength(before)
  })

  it('selectAllBroadcast sets the group to every pane', () => {
    const store = storeWithWorkspace({ ...SINGLE_TERMINAL, terminalCount: 4, agentIds: panes(4) })
    store.getState().toggleBroadcast()
    store.getState().clearBroadcast()
    store.getState().selectAllBroadcast()
    const ws = activeWorkspace(store)
    expect([...ws.broadcastLeafIds].sort()).toEqual(
      [...collectLeaves(ws.layout).map((l) => l.id)].sort()
    )
  })

  it('clearBroadcast empties the group and leaves the mode flag unchanged', () => {
    const store = storeWithWorkspace({ ...SINGLE_TERMINAL, terminalCount: 4, agentIds: panes(4) })
    store.getState().toggleBroadcast()
    const activeBefore = activeWorkspace(store).broadcastActive
    store.getState().clearBroadcast()
    const ws = activeWorkspace(store)
    expect(ws.broadcastActive).toBe(activeBefore)
    expect(ws.broadcastLeafIds).toEqual([])
  })

  it('closePane prunes the closed pane from the broadcast group', () => {
    const store = storeWithWorkspace()
    store.getState().splitPane(activeWorkspace(store).focusedLeafId, 'horizontal')
    store.getState().toggleBroadcast() // both panes selected
    const leaves = collectLeaves(activeWorkspace(store).layout)
    const closed = leaves[0].id
    store.getState().closePane(closed)
    expect(activeWorkspace(store).broadcastLeafIds).not.toContain(closed)
    expect(activeWorkspace(store).broadcastLeafIds).toHaveLength(1)
  })
})

describe('selectWorkspaceByTerminalId', () => {
  it('finds the workspace whose layout contains the terminalId', () => {
    const store = storeWithWorkspace({ ...SINGLE_TERMINAL, terminalCount: 2, agentIds: panes(2) })
    const ws = activeWorkspace(store)
    const termId = collectLeaves(ws.layout)[0].terminalId
    expect(selectWorkspaceByTerminalId(store.getState(), termId)?.id).toBe(ws.id)
  })

  it('returns undefined for an unknown terminalId', () => {
    const store = storeWithWorkspace()
    expect(selectWorkspaceByTerminalId(store.getState(), 'nope')).toBeUndefined()
  })
})

// --- selectFocusedTerminalId ----------------------------------------------

describe('selectFocusedTerminalId', () => {
  it('resolves the focused leaf of the active workspace to its terminalId', () => {
    const store = storeWithWorkspace({ ...SINGLE_TERMINAL, terminalCount: 2, agentIds: panes(2) })
    const ws = activeWorkspace(store)
    const second = collectLeaves(ws.layout)[1]
    store.getState().setFocusedLeaf(second.id)
    expect(selectFocusedTerminalId(store.getState())).toBe(second.terminalId)
  })

  it('follows the active workspace when the user switches tabs', () => {
    const store = storeWithWorkspace()
    const first = activeWorkspace(store)
    store.getState().createWorkspace(SINGLE_TERMINAL)
    store.getState().setActiveWorkspace(first.id)
    expect(selectFocusedTerminalId(store.getState())).toBe(collectLeaves(first.layout)[0].terminalId)
  })

  it('returns undefined when there is no workspace', () => {
    expect(selectFocusedTerminalId(freshStore().getState())).toBeUndefined()
  })
})

// --- reorderPane ----------------------------------------------------------

const TWO_PANES: CreateWorkspaceConfig = {
  cwd: 'C:/w',
  terminalCount: 2,
  agentIds: ['claude-code', 'terminal']
}

const FOUR_PANES: CreateWorkspaceConfig = {
  cwd: 'C:/w',
  terminalCount: 4,
  agentIds: ['claude-code', 'terminal', 'codex', 'opencode']
}

describe('reorderPane', () => {
  it('moves a pane to the target slot, reflowing the rest, in the active workspace', () => {
    const store = storeWithWorkspace(FOUR_PANES)
    const ids = collectLeaves(activeWorkspace(store).layout).map((l) => l.id)
    // Drag pane 0 onto pane 2: [0,1,2,3] -> [1,2,0,3]
    store.getState().reorderPane(ids[0], ids[2])
    const after = collectLeaves(activeWorkspace(store).layout).map((l) => l.id)
    expect(after).toEqual([ids[1], ids[2], ids[0], ids[3]])
  })

  it('swaps two panes when there are only two slots', () => {
    const store = storeWithWorkspace(TWO_PANES)
    const [a, b] = collectLeaves(activeWorkspace(store).layout)
    store.getState().reorderPane(a.id, b.id)
    const after = collectLeaves(activeWorkspace(store).layout)
    expect(after[0].id).toBe(b.id)
    expect(after[1].id).toBe(a.id)
    // The agent override travels with the node to its new slot.
    expect(after[0].agentId).toBe(b.agentId)
    expect(after[1].agentId).toBe(a.agentId)
  })

  it('keeps focusedLeafId on the dragged pane after the reorder', () => {
    const store = storeWithWorkspace(FOUR_PANES)
    const ids = collectLeaves(activeWorkspace(store).layout).map((l) => l.id)
    store.getState().setFocusedLeaf(ids[0])
    store.getState().reorderPane(ids[0], ids[2])
    expect(activeWorkspace(store).focusedLeafId).toBe(ids[0])
  })

  it('keeps broadcast membership with the moved pane', () => {
    const store = storeWithWorkspace(FOUR_PANES)
    const ids = collectLeaves(activeWorkspace(store).layout).map((l) => l.id)
    store.getState().toggleBroadcastMember(ids[0])
    store.getState().reorderPane(ids[0], ids[2])
    expect(activeWorkspace(store).broadcastLeafIds).toContain(ids[0])
    expect(collectLeaves(activeWorkspace(store).layout).some((l) => l.id === ids[0])).toBe(true)
  })

  it('no-ops when the two ids are the same', () => {
    const store = storeWithWorkspace(FOUR_PANES)
    const before = collectLeaves(activeWorkspace(store).layout).map((l) => l.id)
    store.getState().reorderPane(before[0], before[0])
    const after = collectLeaves(activeWorkspace(store).layout).map((l) => l.id)
    expect(after).toEqual(before)
  })

  it('no-ops when a leaf id does not exist', () => {
    const store = storeWithWorkspace(FOUR_PANES)
    const before = collectLeaves(activeWorkspace(store).layout).map((l) => l.id)
    store.getState().reorderPane(before[0], 'nonexistent')
    const after = collectLeaves(activeWorkspace(store).layout).map((l) => l.id)
    expect(after).toEqual(before)
  })

  it('leaves other (inactive) workspaces untouched', () => {
    const store = storeWithWorkspace(FOUR_PANES) // workspace 1
    const firstWsId = store.getState().activeWorkspaceId
    const firstLayoutBefore = store.getState().workspaces.find((w) => w.id === firstWsId)!.layout
    store.getState().createWorkspace(FOUR_PANES) // workspace 2 — now the active one
    const ids = collectLeaves(activeWorkspace(store).layout).map((l) => l.id)
    store.getState().reorderPane(ids[0], ids[2])
    const firstLayoutAfter = store.getState().workspaces.find((w) => w.id === firstWsId)!.layout
    // mapActive maps only the active workspace, so the inactive one's layout
    // object is returned untouched — same reference, not just deep-equal.
    expect(firstLayoutAfter).toBe(firstLayoutBefore)
  })
})

// --- worktree panes ---------------------------------------------------------

describe('worktree panes', () => {
  function workspaceWithWorktrees(): StoreApi<AppStore> {
    const store = freshStore()
    store.getState().createWorkspace({
      cwd: 'C:/dev/myapp',
      terminalCount: 1,
      agentIds: ['claude-code'],
      worktreeMode: true
    })
    return store
  }

  it('createWorkspace records worktreeMode (default false)', () => {
    const store = workspaceWithWorktrees()
    expect(store.getState().workspaces[0].worktreeMode).toBe(true)
    store.getState().createWorkspace({ cwd: 'x', terminalCount: 1, agentIds: [] })
    expect(store.getState().workspaces[1].worktreeMode).toBe(false)
  })

  it('spawnWorktreePane splits the requester leaf with binding fields and focuses it', () => {
    const store = workspaceWithWorktrees()
    const ws = store.getState().workspaces[0]
    const requester = collectLeaves(ws.layout)[0]
    store.getState().spawnWorktreePane({
      requesterTerminalId: requester.terminalId,
      path: 'C:/dev/myapp.worktrees/feat-login',
      branch: 'feat/login',
      prompt: 'Implement login'
    })
    const after = store.getState().workspaces[0]
    const leaves = collectLeaves(after.layout)
    expect(leaves).toHaveLength(2)
    const worker = leaves.find((l) => l.worktreeBranch === 'feat/login')!
    expect(worker.cwd).toBe('C:/dev/myapp.worktrees/feat-login')
    expect(worker.agentId).toBe('claude-code') // inherited from requester
    expect(worker.initialPrompt).toBe('Implement login')
    expect(after.focusedLeafId).toBe(worker.id)
  })

  it('spawnWorktreePane never lets a worker inherit bypass, and keeps safe modes per agent', () => {
    const store = workspaceWithWorktrees()
    const requester = collectLeaves(store.getState().workspaces[0].layout)[0]
    store.getState().seedPaneLaunchMode(requester.id, 'bypass')
    const spawn = (branch: string, agentId?: string): void =>
      store.getState().spawnWorktreePane({
        requesterTerminalId: requester.terminalId,
        path: `C:/dev/myapp.worktrees/${branch}`,
        branch,
        prompt: 'x',
        ...(agentId ? { agentId } : {})
      })
    spawn('same')
    spawn('other', 'codex')
    const leaves = collectLeaves(store.getState().workspaces[0].layout)
    expect(leaves.find((l) => l.worktreeBranch === 'same')?.launchMode).toBe('default')
    expect(leaves.find((l) => l.worktreeBranch === 'other')?.launchMode).toBe('auto')
  })

  it('spawnWorktreePane skips a bypass Settings default when the requester has no own mode', () => {
    const store = workspaceWithWorktrees()
    const requester = collectLeaves(store.getState().workspaces[0].layout)[0]
    store.getState().spawnWorktreePane({
      requesterTerminalId: requester.terminalId,
      path: 'C:/dev/myapp.worktrees/c',
      branch: 'c',
      prompt: 'x',
      launchModePrefs: { 'claude-code': 'bypass' }
    })
    const worker = collectLeaves(store.getState().workspaces[0].layout).find((l) => l.worktreeBranch === 'c')
    expect(worker?.launchMode).toBe('default')
  })

  it('spawnWorktreePane inherits a safe requester mode and skips a bypass Settings default', () => {
    const store = workspaceWithWorktrees()
    const requester = collectLeaves(store.getState().workspaces[0].layout)[0]
    store.getState().seedPaneLaunchMode(requester.id, 'plan')
    store.getState().spawnWorktreePane({
      requesterTerminalId: requester.terminalId,
      path: 'C:/dev/myapp.worktrees/a',
      branch: 'a',
      prompt: 'x'
    })
    store.getState().spawnWorktreePane({
      requesterTerminalId: requester.terminalId,
      path: 'C:/dev/myapp.worktrees/b',
      branch: 'b',
      prompt: 'x',
      agentId: 'codex',
      launchModePrefs: { codex: 'yolo' }
    })
    const leaves = collectLeaves(store.getState().workspaces[0].layout)
    expect(leaves.find((l) => l.worktreeBranch === 'a')?.launchMode).toBe('plan')
    expect(leaves.find((l) => l.worktreeBranch === 'b')?.launchMode).toBe('auto')
  })

  it('spawnWorktreePane is a no-op when worktreeMode is off or requester unknown', () => {
    const store = freshStore()
    store.getState().createWorkspace({ cwd: 'x', terminalCount: 1, agentIds: ['claude-code'] })
    const requester = collectLeaves(store.getState().workspaces[0].layout)[0]
    store.getState().spawnWorktreePane({
      requesterTerminalId: requester.terminalId,
      path: 'p',
      branch: 'b',
      prompt: 'q'
    })
    expect(collectLeaves(store.getState().workspaces[0].layout)).toHaveLength(1)

    // An id that matches no leaf anywhere (e.g. the pane closed between the
    // MCP call starting and the event arriving) must also no-op, not throw.
    store.getState().spawnWorktreePane({
      requesterTerminalId: 'no-such-terminal',
      path: 'p',
      branch: 'b',
      prompt: 'q'
    })
    expect(collectLeaves(store.getState().workspaces[0].layout)).toHaveLength(1)
  })

  it('spawnWorktreePane targets the requester\'s workspace even when a different one is active', () => {
    const store = freshStore()
    store.getState().createWorkspace({
      cwd: 'C:/dev/myapp',
      terminalCount: 1,
      agentIds: ['claude-code'],
      worktreeMode: true
    })
    const ws1Id = store.getState().workspaces[0].id
    const requester = collectLeaves(store.getState().workspaces[0].layout)[0]

    // createWorkspace makes the new workspace active, so ws2 is now active —
    // the MCP tool call still names ws1's pane as requester.
    store.getState().createWorkspace({ cwd: 'C:/dev/other', terminalCount: 1, agentIds: [] })
    const ws2Id = store.getState().workspaces[1].id
    expect(store.getState().activeWorkspaceId).toBe(ws2Id)
    const ws2LeavesBefore = collectLeaves(store.getState().workspaces[1].layout)

    store.getState().spawnWorktreePane({
      requesterTerminalId: requester.terminalId,
      path: 'C:/dev/myapp.worktrees/feat-login',
      branch: 'feat/login',
      prompt: 'Implement login'
    })

    const ws1After = store.getState().workspaces.find((w) => w.id === ws1Id)!
    const ws2After = store.getState().workspaces.find((w) => w.id === ws2Id)!
    const ws1Leaves = collectLeaves(ws1After.layout)
    expect(ws1Leaves).toHaveLength(2)
    expect(ws1Leaves.some((l) => l.worktreeBranch === 'feat/login')).toBe(true)
    // The active workspace (ws2) must be untouched by a spawn targeting ws1.
    expect(collectLeaves(ws2After.layout)).toEqual(ws2LeavesBefore)
  })

  it('clearWorktreeBinding clears the badge field and relocates the pane off the deleted dir', () => {
    const store = workspaceWithWorktrees()
    const requester = collectLeaves(store.getState().workspaces[0].layout)[0]
    store.getState().spawnWorktreePane({
      requesterTerminalId: requester.terminalId,
      path: 'C:/dev/myapp.worktrees/feat-login',
      branch: 'feat/login',
      prompt: 'x'
    })
    store.getState().clearWorktreeBinding('C:/dev/myapp.worktrees/feat-login')
    const leaves = collectLeaves(store.getState().workspaces[0].layout)
    expect(leaves.every((l) => l.worktreeBranch === undefined)).toBe(true)
    // cwd/initialPrompt must clear too — the worktree directory no longer
    // exists, so leaving them set would respawn the pane into a dead path or
    // replay the original prompt; clearing cwd lets it relocate to the
    // workspace root instead (TerminalPane's existing respawn effect).
    const worker = leaves.find((l) => l.id !== requester.id)!
    expect(worker.cwd).toBeUndefined()
    expect(worker.initialPrompt).toBeUndefined()
  })

  it('clearWorktreeBinding matches paths across / and \\ separator styles', () => {
    const store = workspaceWithWorktrees()
    const requester = collectLeaves(store.getState().workspaces[0].layout)[0]
    store.getState().spawnWorktreePane({
      requesterTerminalId: requester.terminalId,
      // Leaf's cwd mixes styles, as Rust PathBuf output sometimes does on Windows.
      path: 'C:/dev/myapp.worktrees\\feat-login',
      branch: 'feat/login',
      prompt: 'x'
    })
    // Clear using the forward-slash form only — must still match the mixed leaf.
    store.getState().clearWorktreeBinding('C:/dev/myapp.worktrees/feat-login')
    const leaves = collectLeaves(store.getState().workspaces[0].layout)
    expect(leaves.every((l) => l.worktreeBranch === undefined)).toBe(true)
    const worker = leaves.find((l) => l.id !== requester.id)!
    expect(worker.cwd).toBeUndefined()
    expect(worker.initialPrompt).toBeUndefined()
  })

  it('setPaneAgent clears a pending initialPrompt', () => {
    const store = workspaceWithWorktrees()
    const requester = collectLeaves(store.getState().workspaces[0].layout)[0]
    store.getState().spawnWorktreePane({
      requesterTerminalId: requester.terminalId,
      path: 'p',
      branch: 'b',
      prompt: 'the brief'
    })
    const worker = collectLeaves(store.getState().workspaces[0].layout).find(
      (l) => l.worktreeBranch === 'b'
    )!
    store.getState().setPaneAgent(worker.id, 'codex')
    const updated = collectLeaves(store.getState().workspaces[0].layout).find(
      (l) => l.id === worker.id
    )!
    expect(updated.initialPrompt).toBeUndefined()
  })

  it('createWorkspace stamps paneWorktrees onto leaves in pane order', () => {
    const store = freshStore()
    store.getState().createWorkspace({
      cwd: 'C:/dev/myapp',
      terminalCount: 3,
      agentIds: ['claude-code', 'terminal', 'claude-code'],
      worktreeMode: true,
      paneWorktrees: [
        { path: 'C:/dev/myapp.worktrees/claude-code-1', branch: 'swarm/claude-code-1' },
        null,
        { path: 'C:/dev/myapp.worktrees/claude-code-2', branch: 'swarm/claude-code-2' }
      ]
    })
    const leaves = collectLeaves(store.getState().workspaces[0].layout)
    expect(leaves[0].cwd).toBe('C:/dev/myapp.worktrees/claude-code-1')
    expect(leaves[0].worktreeBranch).toBe('swarm/claude-code-1')
    expect(leaves[1].cwd).toBeUndefined()
    expect(leaves[1].worktreeBranch).toBeUndefined()
    expect(leaves[2].worktreeBranch).toBe('swarm/claude-code-2')
  })
})


describe('drop target', () => {
  it('starts with no drop target', () => {
    expect(freshStore().getState().dropTargetTerminalId).toBeNull()
  })

  it('sets and clears the drop target', () => {
    const store = freshStore()
    store.getState().setDropTarget('term-1')
    expect(store.getState().dropTargetTerminalId).toBe('term-1')
    store.getState().setDropTarget(null)
    expect(store.getState().dropTargetTerminalId).toBeNull()
  })
})

// --- revealTerminal -------------------------------------------------------

describe('revealTerminal', () => {
  it('activates the owning workspace and focuses the pane', () => {
    const store = freshStore()
    store.getState().createWorkspace({ cwd: '/one', terminalCount: 2, agentIds: panes(2) })
    const first = activeWorkspace(store)
    const targetLeaf = collectLeaves(first.layout)[1]
    store.getState().createWorkspace(SINGLE_TERMINAL) // becomes active
    expect(store.getState().activeWorkspaceId).not.toBe(first.id)

    store.getState().revealTerminal(targetLeaf.terminalId)

    const s = store.getState()
    expect(s.activeWorkspaceId).toBe(first.id)
    const ws = s.workspaces.find((w) => w.id === first.id)
    expect(ws?.focusedLeafId).toBe(targetLeaf.id)
  })

  it('is a no-op for an unknown terminal', () => {
    const store = storeWithWorkspace()
    const before = store.getState().activeWorkspaceId
    store.getState().revealTerminal('nope')
    expect(store.getState().activeWorkspaceId).toBe(before)
  })
})

// --- dockPane / applySnapLayout ---------------------------------------------

describe('dockPane', () => {
  it('docks a pane beside another, focuses it and ends the zoom', () => {
    const store = storeWithWorkspace(FOUR_PANES)
    const ids = collectLeaves(activeWorkspace(store).layout).map((l) => l.id)
    store.getState().toggleZoom(ids[3])
    store.getState().dockPane(ids[0], ids[3], 'bottom')
    const ws = activeWorkspace(store)
    expect(collectLeaves(ws.layout).map((l) => l.id)).toEqual([ids[1], ids[2], ids[3], ids[0]])
    expect(ws.focusedLeafId).toBe(ids[0])
    expect(ws.zoomedLeafId).toBeUndefined()
  })

  it('ignores drawered panes and self-drops', () => {
    const store = storeWithWorkspace(FOUR_PANES)
    const ids = collectLeaves(activeWorkspace(store).layout).map((l) => l.id)
    store.getState().drawerPane(ids[1])
    const before = activeWorkspace(store).layout
    store.getState().dockPane(ids[0], ids[1], 'left')
    store.getState().dockPane(ids[0], ids[0], 'left')
    expect(activeWorkspace(store).layout).toBe(before)
  })
})

describe('applySnapLayout', () => {
  it('rebuilds the layout with the dragged pane in the chosen slot', () => {
    const store = storeWithWorkspace(TWO_PANES)
    const [a, b] = collectLeaves(activeWorkspace(store).layout)
    store.getState().applySnapLayout(a.id, 'rows', 1)
    const ws = activeWorkspace(store)
    expect(ws.layout.type === 'split' && ws.layout.direction).toBe('vertical')
    expect(collectLeaves(ws.layout).map((l) => l.id)).toEqual([b.id, a.id])
    expect(ws.focusedLeafId).toBe(a.id)
  })

  it('leaves the workspace untouched for a preset that does not fit', () => {
    const store = storeWithWorkspace(TWO_PANES)
    const [a] = collectLeaves(activeWorkspace(store).layout)
    const before = activeWorkspace(store).layout
    store.getState().applySnapLayout(a.id, 'grid', 0)
    expect(activeWorkspace(store).layout).toBe(before)
  })
})

describe('account session coupling', () => {
  it('binds fresh and resumed panes to their own profiles and clears resume identity on account switch', () => {
    const sessionId = '018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e6f'
    const store = storeWithWorkspace({ cwd: 'C:/work', terminalCount: 1, agentIds: ['codex'], accountIds: ['new-profile'], resumePanes: [{ agentId: 'codex', sessionId, cwd: 'C:/work', accountId: 'saved-profile' }] })
    const leaves = collectLeaves(activeWorkspace(store).layout)
    expect(leaves.map(leaf => leaf.accountId)).toEqual(['new-profile', 'saved-profile'])
    store.getState().setPaneAccount(leaves[1].id, 'new-profile')
    const switched = collectLeaves(activeWorkspace(store).layout)[1]
    expect(switched.accountId).toBe('new-profile')
    expect(switched.sessionId).toBeUndefined()
    expect(switched.resumeSessionId).toBeUndefined()
  })

  it('keeps the conversation when the session was carried over to the new profile', () => {
    const sessionId = '018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e6f'
    const store = storeWithWorkspace({ cwd: 'C:/work', terminalCount: 0, agentIds: [], resumePanes: [{ agentId: 'claude-code', sessionId, cwd: 'C:/work', accountId: 'profile-a' }] })
    const leaf = collectLeaves(activeWorkspace(store).layout)[0]
    store.getState().setPaneAccount(leaf.id, 'profile-b', true)
    const switched = collectLeaves(activeWorkspace(store).layout)[0]
    expect(switched.accountId).toBe('profile-b')
    expect(switched.resumeSessionId).toBe(sessionId)
    expect(switched.continueSession).toBeUndefined()
  })

  // SWA-110: a queued switch fires once the agent is idle, which may be while
  // the user looks at another workspace — it must not be silently skipped.
  it('switches a pane in a background workspace', () => {
    const sessionId = '018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e6f'
    const store = storeWithWorkspace({ cwd: 'C:/work', terminalCount: 0, agentIds: [], resumePanes: [{ agentId: 'claude-code', sessionId, cwd: 'C:/work', accountId: 'profile-a' }] })
    const background = activeWorkspace(store)
    const leaf = collectLeaves(background.layout)[0]
    store.getState().createWorkspace(SINGLE_TERMINAL)
    expect(store.getState().activeWorkspaceId).not.toBe(background.id)
    store.getState().setPaneAccount(leaf.id, 'profile-b', true)
    const ws = store.getState().workspaces.find((w) => w.id === background.id)
    const switched = ws && findLeaf(ws.layout, leaf.id)
    expect(switched?.accountId).toBe('profile-b')
    expect(switched?.resumeSessionId).toBe(sessionId)
  })
})

it('changing agent drops its account and one-shot profile login command', () => {
  const store = storeWithWorkspace({ cwd: 'C:/work', terminalCount: 1, agentIds: ['claude-code'], accountIds: ['profile-a'], startupCommands: ['claude auth login'] })
  const leaf = collectLeaves(activeWorkspace(store).layout)[0]
  store.getState().setPaneAgent(leaf.id, 'codex')
  const changed = collectLeaves(activeWorkspace(store).layout)[0]
  expect(changed.accountId).toBeUndefined()
  expect(changed.startupCommand).toBeUndefined()
})

it('worktree workers inherit only same-agent accounts while keeping conversations separate', () => {
  const sessionId = '018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e6f'
  for (const profile of [undefined, 'codex-profile']) {
    for (const agentId of [undefined, 'codex', 'claude-code']) {
      const store = storeWithWorkspace({ cwd: 'C:/work', terminalCount: 1, agentIds: ['codex'], accountIds: [profile], worktreeMode: true })
      const requester = collectLeaves(activeWorkspace(store).layout)[0]
      store.getState().recordPaneSession(requester.terminalId, 'codex', sessionId)
      store.getState().spawnWorktreePane({ requesterTerminalId: requester.terminalId, path: 'C:/work.worktrees/test', branch: 'test', prompt: 'private worker brief', agentId })
      const workspace = activeWorkspace(store)
      const worker = collectLeaves(workspace.layout)[1]
      expect(worker.accountId).toBe(agentId === 'claude-code' ? undefined : profile)
      expect(worker.sessionId).toBeUndefined()
      expect(worker.resumeSessionId).toBeUndefined()
      const snapshot = toSaved(workspace, 'default', 1)!
      expect(snapshot.layout.type).toBe('split')
      if (snapshot.layout.type !== 'split') throw new Error('Expected worker split')
      expect(snapshot.layout.children[1]).toMatchObject({ agentId: agentId ?? 'codex', cwd: 'C:/work.worktrees/test', worktreeBranch: 'test' })
      if (snapshot.layout.children[1].type !== 'leaf') throw new Error('Expected worker leaf')
      expect(snapshot.layout.children[1].accountId).toBe(worker.accountId)
      expect(snapshot.layout.children[1].sessionId).toBeUndefined()
      expect(JSON.stringify(snapshot)).not.toContain('private worker brief')
    }
  }
})
