import { describe, expect, it } from 'vitest'
import { collectLeaves, updateLeaf } from './layout-tree'
import {
  autoOpenList, captureSession, desktopStartup, fromSaved, MAX_AUTO_PINNED, moveAutoOpen, pinIfNew,
  readSaved, readSession, setAutoOpen, storeSession, toSaved, upsertSaved, SAVED_WORKSPACES_KEY,
  SESSION_KEY, type SavedLeaf, type SavedNode, type SavedWorkspace,
} from './saved-workspaces'
import type { Workspace } from '@/store/app-store'

const session = '018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e6f'
const workspace: Workspace = {
  id: 'live', savedId: 'saved', name: 'Project', cwd: 'C:/project', worktreeMode: true,
  focusedLeafId: 'a', broadcastActive: true, broadcastLeafIds: ['a'], zoomedLeafId: 'a',
  layout: { type: 'split', id: 'split', direction: 'horizontal', sizes: [30, 70], children: [
    { type: 'leaf', id: 'a', terminalId: 'ta', agentId: 'codex', sessionId: session, launchMode: 'safe', initialPrompt: 'private brief' },
    { type: 'leaf', id: 'b', terminalId: 'tb', cwd: 'C:/project.worktrees/test', worktreeBranch: 'test', startupCommand: 'private command' }
  ] }
}
function saved(): SavedWorkspace { return toSaved(workspace, 'powershell', 10, true)! }
function savedLeavesOf(w: SavedWorkspace): SavedLeaf[] {
  const walk = (n: SavedNode): SavedLeaf[] => n.type === 'leaf' ? [n] : n.children.flatMap(walk)
  return walk(w.layout)
}
function storage(raw: string | null) { return { getItem: (key: string) => key === SAVED_WORKSPACES_KEY ? raw : null } }

describe('previous desktop session', () => {
  const entry = (id: string, updatedAt = 1): SavedWorkspace => ({ ...saved(), id, updatedAt })
  it('records only the order, saved ids and focused positions of eligible workspaces', () => {
    const snapshot = captureSession([
      { ...workspace, id: 'forgotten', savedId: undefined }, { ...workspace, id: 'other', savedId: 'other-saved' },
      { ...workspace, focusedLeafId: 'b' },
    ], workspace.id)
    expect(snapshot).toEqual({ open: [{ id: 'other-saved', focus: 0 }, { id: 'saved', focus: 1 }], activeId: 'saved' })
    const values = new Map<string, string>()
    const store = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) }
    expect(readSession(store)).toEqual({ open: [] })
    storeSession(store, snapshot)
    expect(readSession(store)).toEqual(snapshot)
    storeSession(store, null)
    expect(readSession(store)).toBeNull()
    expect(values.get(SESSION_KEY)).not.toContain('other-saved')
  })

  it('puts pins first, skips stale or duplicate ids, and leaves pre-sign-in eligibility alone', () => {
    const entries = [entry('a'), { ...entry('b'), autoOpen: 1 }, entry('c'), { ...entry('d'), autoOpen: 0 }, entry('closed')]
    const open = ['c', 'a', 'd', 'c', 'missing'].map(id => ({ id, focus: 1 }))
    const snapshot = readSession({ getItem: () => JSON.stringify({ version: 1, open: [...open, null, { id: 'a', focus: -1 }] }) })
    expect(desktopStartup(entries, snapshot).map(w => w.id)).toEqual(['d', 'b', 'c', 'a'])
    expect(desktopStartup(entries, null)).toEqual(autoOpenList(entries))
    expect(autoOpenList(entries).map(w => w.id)).toEqual(['d', 'b'])
    expect(desktopStartup(entries, readSession({ getItem: () => '{oops' }))).toEqual(autoOpenList(entries))
  })

  it('preserves every open layout across both saves and hydration above the history cap', () => {
    const open = Array.from({ length: 28 }, (_, i) => ({ id: String(i), focus: 0 }))
    const ids = new Set(open.map(w => w.id))
    let entries: SavedWorkspace[] = [{ ...entry('pinned'), autoOpen: 0 }]
    for (const w of open) entries = upsertSaved(entries, entry(w.id, +w.id), ids)
    entries = upsertSaved(entries, entry('closed', 99), ids)
    const values = new Map<string, string>()
    const store = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) }
    storeSession(store, { open })
    values.set(SAVED_WORKSPACES_KEY, JSON.stringify({ version: 1, workspaces: entries }))
    expect(readSaved(store)).toHaveLength(29)
    expect(desktopStartup(readSaved(store), readSession(store)).map(w => w.id)).toEqual(['pinned', ...ids])
    storeSession(store, { open: [] })
    expect(readSaved(store)).toHaveLength(24)
  })
})

describe('saved workspace snapshots', () => {
  it('round-trips the exact split shape and resolved shell with fresh runtime ids', () => {
    let n = 0
    const restored = fromSaved(saved(), () => `new-${++n}`)
    expect(restored.savedId).toBe('saved')
    expect(restored.worktreeMode).toBe(true)
    expect(restored.accountSelections).toBeUndefined()
    expect(restored.layout.type === 'split' && restored.layout.sizes).toEqual([30, 70])
    const leaves = collectLeaves(restored.layout)
    expect(leaves[0]).toMatchObject({ agentId: 'codex', shellId: 'powershell', cwd: 'C:/project', resumeSessionId: session, sessionId: session, launchMode: 'safe' })
    expect(leaves[1]).toMatchObject({ agentId: 'terminal', worktreeBranch: 'test' })
    expect(new Set([restored.id, restored.layout.id, ...leaves.flatMap(l => [l.id, l.terminalId])]).size).toBe(6)
    expect(restored.broadcastActive).toBe(false)
    expect(restored.zoomedLeafId).toBeUndefined()
  })
  it('never persists layout ids, brief text, startup commands or broadcast', () => {
    const value = JSON.stringify(saved())
    for (const field of ['"id":"split"', '"id":"a"', '"id":"live"', 'initialPrompt', 'startupCommand', 'broadcast', 'zoomedLeafId', 'private']) expect(value).not.toContain(field)
    expect(toSaved({ ...workspace, savedId: undefined }, 'default', 1)).toBeUndefined()
  })
  it('stores pane ids only when asked (terminal host on)', () => {
    expect(savedLeavesOf(toSaved(workspace, 'powershell', 10)!).map(l => l.terminalId)).toEqual([undefined, undefined])
  })
  it('keeps each pane id as the reattach key, but restores fresh ids by default', () => {
    const leaves = savedLeavesOf(saved())
    expect(leaves.map(l => l.terminalId)).toEqual(['ta', 'tb'])
    const raw = JSON.stringify({ version: 1, workspaces: [saved()] })
    expect(savedLeavesOf(readSaved(storage(raw))[0]).map(l => l.terminalId)).toEqual(['ta', 'tb'])
    const bad = raw.replace('"ta"', '"t a;x"')
    expect(savedLeavesOf(readSaved(storage(bad))[0])[0].terminalId).toBeUndefined()
    let n = 0
    expect(collectLeaves(fromSaved(saved(), () => `new-${++n}`).layout).map(l => l.terminalId)).not.toContain('ta')
  })
  it('reattaches a pane under its old id with the host-known agent and folder', () => {
    let n = 0
    const restored = fromSaved(saved(), () => `new-${++n}`, leaf =>
      leaf.terminalId === 'ta' ? { terminalId: 'ta', agentId: 'claude-code', cwd: 'C:/moved' } : undefined)
    const [a, b] = collectLeaves(restored.layout)
    expect(a).toMatchObject({ terminalId: 'ta', agentId: 'claude-code', cwd: 'C:/moved' })
    // The saved session belonged to another agent: it must not follow.
    expect(a.sessionId).toBeUndefined()
    expect(a.resumeSessionId).toBeUndefined()
    expect(b.terminalId).toMatch(/^new-/)
  })
  it('keeps a reattached session after the owner and session are verified', () => {
    const restored = fromSaved(saved(), () => crypto.randomUUID(), leaf =>
      leaf.terminalId === 'ta' ? { terminalId: 'ta', agentId: 'codex', accountId: null, cwd: 'C:/project', sessionId: session, verifiedSession: true } : undefined)
    expect(collectLeaves(restored.layout)[0]).toMatchObject({ terminalId: 'ta', sessionId: session, resumeSessionId: session })
  })
  it.each([undefined, session])('never infers an unpooled live conversation from launch metadata %s', sessionId => {
    const restored = fromSaved(saved(), () => crypto.randomUUID(), leaf =>
      leaf.terminalId === 'ta' ? { terminalId: 'ta', agentId: 'codex', accountId: null, cwd: 'C:/project', sessionId } : undefined)
    const [leaf] = collectLeaves(restored.layout)
    expect(leaf.unverifiedSession).toBe(true)
    expect(leaf.sessionId).toBeUndefined()
    expect(leaf.resumeSessionId).toBeUndefined()
    const snapshot = toSaved(restored, 'default', 1)!
    expect(JSON.stringify(snapshot)).not.toContain('unverifiedSession')
  })
  it.each(['codex', 'claude-code'])('keeps only a transcript preview on the same surviving %s process', agentId => {
    const report = { id: session, spawn: crypto.randomUUID() }
    const ws = { ...workspace, layout: updateLeaf(workspace.layout, 'a', { agentId, reportedThread: report }) }
    const snapshot = toSaved(ws, 'default', 1, true)!
    const [stored] = readSaved(storage(JSON.stringify({ version: 1, workspaces: [snapshot] })))
    const live = { terminalId: 'ta', spawn: report.spawn, agentId, accountId: null, cwd: 'C:/project' }
    const restore = (overrides = {}, data = stored) =>
      fromSaved(data, () => crypto.randomUUID(), leaf => leaf.terminalId === 'ta' ? { ...live, ...overrides } : undefined)
    const first = restore()
    const [pane] = collectLeaves(first.layout)
    expect(pane.reportedThread).toEqual(report)
    expect(pane.sessionId).toBeUndefined()
    expect(pane.resumeSessionId).toBeUndefined()
    expect(pane.unverifiedSession).toBe(true)
    expect(collectLeaves(restore({}, toSaved(first, 'default', 2, true)!).layout)[0].reportedThread).toEqual(report)
    for (const mismatch of [{ spawn: 'other' }, { accountId: 'other' }, { cwd: 'elsewhere' }, { agentId: 'terminal' }])
      expect(collectLeaves(restore(mismatch).layout)[0].reportedThread).toBeUndefined()
    expect(collectLeaves(fromSaved(stored, () => crypto.randomUUID()).layout)[0].reportedThread).toBeUndefined()
  })
  it('keeps an explicitly selected resume session, but rejects shell injection', () => {
    const single = { ...workspace, layout: { type: 'leaf' as const, id: 'a', terminalId: 'ta', agentId: 'claude-code', resumeSessionId: session } }
    expect(collectLeaves(fromSaved(toSaved(single, 'default', 1)!, () => crypto.randomUUID()).layout)[0].resumeSessionId).toBe(session)
    const bad = saved()
    if (bad.layout.type === 'split' && bad.layout.children[0].type === 'leaf') bad.layout.children[0].sessionId = 'id; run something'
    expect(collectLeaves(fromSaved(bad, () => crypto.randomUUID()).layout)[0].resumeSessionId).toBeUndefined()
  })
})

describe('saved workspace storage', () => {
  it('tolerates missing, broken and wrongly shaped storage', () => {
    for (const raw of [null, 'garbage', '{}', '[]', '{"version":1,"workspaces":false}']) expect(readSaved(storage(raw))).toEqual([])
  })
  it('validates whole trees and drops damaged entries independently', () => {
    const good = saved()
    const broken = { ...good, id: 'bad', layout: { type: 'split', direction: 'horizontal', sizes: [0, 100], children: [] } }
    expect(readSaved(storage(JSON.stringify({ version: 1, workspaces: [null, broken, good, good] })))).toEqual([good])
  })
  it('refuses to overwrite a storage format from a newer version', () => {
    expect(() => readSaved(storage('{"version":2,"workspaces":[]}'))).toThrow('newer')
  })
  it('upserts by stable id, sorts newest first and caps the list at 24', () => {
    let list: SavedWorkspace[] = []
    for (let i = 0; i < 30; i++) list = upsertSaved(list, { ...saved(), id: `saved-${i}`, updatedAt: i })
    expect(list).toHaveLength(24)
    expect(list[0].id).toBe('saved-29')
    list = upsertSaved(list, { ...saved(), id: 'saved-10', name: 'Renamed', updatedAt: 100 })
    expect(list[0].name).toBe('Renamed')
    expect(list.filter(w => w.id === 'saved-10')).toHaveLength(1)
  })
})

it('keeps the pool of a surviving pane but restores its session only when independently verified', () => {
  const layout: SavedLeaf = {
    type: 'leaf', agentId: 'claude-code', shellId: 'default', cwd: 'C:/project',
    accountId: 'a', poolId: 'pool', sessionId: session
  }
  const restore = (verifiedSession: boolean, sessionId?: string) => collectLeaves(
    fromSaved({ ...saved(), layout }, () => crypto.randomUUID(), () => ({
      terminalId: 'ta', agentId: layout.agentId, accountId: 'a', cwd: layout.cwd, verifiedSession, sessionId
    })).layout
  )[0]
  for (const leaf of [restore(false), restore(false, session), restore(true)]) {
    expect(leaf.accountId).toBe('a')
    expect(leaf.unverifiedSession).toBe(true)
    // Its runtimes wait until the conversation is known (session-proof).
    expect(leaf.poolId).toBe('pool')
    expect(leaf.sessionId).toBeUndefined()
    expect(leaf.resumeSessionId).toBeUndefined()
  }
  // Started with one conversation, now in another: still the same pane and login.
  expect(restore(false, 'other')).toMatchObject({ poolId: 'pool', unverifiedSession: true })
  expect(restore(true, session)).toMatchObject({ poolId: 'pool', sessionId: session, accountId: 'a' })
})

it.each([
  { accountId: 'b' }, { accountId: null }, { accountId: undefined },
  { accountId: 'a', cwd: 'C:/moved' }
])('never attaches stale pool state to a surviving process with mismatched ownership %j', change => {
  const savedPane: SavedLeaf = {
    type: 'leaf', agentId: 'claude-code', shellId: 'default', cwd: 'C:/project',
    accountId: 'a', poolId: 'pool', sessionId: session, launchMode: 'safe'
  }
  const restored = fromSaved({ ...saved(), layout: savedPane }, () => crypto.randomUUID(), () => ({
    terminalId: 'ta', agentId: 'claude-code', cwd: 'C:/project', ...change
  }))
  const [leaf] = collectLeaves(restored.layout)
  expect(leaf.accountId).toBe(change.accountId ?? undefined)
  expect([leaf.resumeSessionId, leaf.sessionId, leaf.poolId, leaf.launchMode]).toEqual(Array(4).fill(undefined))
})

it('retains a session together with its profile across storage and restore while legacy entries use defaults', () => {
  const ws = { ...workspace, layout: { type: 'leaf' as const, id: 'a', terminalId: 'ta', agentId: 'codex', accountId: 'profile-a', sessionId: session } }
  const snapshot = toSaved(ws, 'default', 20)!
  const loaded = readSaved(storage(JSON.stringify({ version: 1, workspaces: [snapshot] })))[0]
  expect(collectLeaves(fromSaved(loaded, () => crypto.randomUUID()).layout)[0]).toMatchObject({ accountId: 'profile-a', sessionId: session, resumeSessionId: session })
  expect(collectLeaves(fromSaved(saved(), () => crypto.randomUUID()).layout)[0].accountId).toBeUndefined()
})

it('keeps the workspace account choice across storage and drops malformed entries', () => {
  const choice = { 'claude-code': { mode: 'fixed' as const, accountId: 'claude-b' }, codex: { mode: 'fixed' as const, accountId: 'codex-c' } }
  const snapshot = { ...toSaved({ ...workspace, accountSelections: choice }, 'default', 20)!, accountSelections: { ...choice, terminal: { mode: 'fixed', accountId: 'x' }, gemini: 'x' } }
  const loaded = readSaved(storage(JSON.stringify({ version: 1, workspaces: [snapshot] })))[0]
  expect(fromSaved(loaded, () => crypto.randomUUID()).accountSelections).toEqual(choice)
})

it('loads a stored legacy round-robin choice as Default', () => {
  const snapshot = { ...toSaved(workspace, 'default', 20)!, accountSelections: { 'claude-code': { mode: 'round-robin' }, codex: { mode: 'round-robin' } } }
  const loaded = readSaved(storage(JSON.stringify({ version: 1, workspaces: [snapshot] })))
  expect(loaded).toHaveLength(1)
  expect(fromSaved(loaded[0], () => crypto.randomUUID()).accountSelections).toBeUndefined()
})

it('keeps a pane\'s pool and a Claude pool choice across storage (SWA-112)', () => {
  const choice = { 'claude-code': { mode: 'pool' as const, poolId: 'pool-1' } }
  const ws = { ...workspace, accountSelections: choice, layout: { type: 'leaf' as const, id: 'a', terminalId: 'ta', agentId: 'claude-code', accountId: 'profile-a', poolId: 'pool-1' } }
  const snapshot = { ...toSaved(ws, 'default', 20)!, accountSelections: { ...choice, codex: { mode: 'pool', poolId: 'pool-1' } } }
  expect((snapshot.layout as { poolId?: string }).poolId).toBe('pool-1')
  const loaded = readSaved(storage(JSON.stringify({ version: 1, workspaces: [snapshot] })))[0]
  const restored = fromSaved(loaded, () => crypto.randomUUID())
  expect(restored.accountSelections).toEqual(choice)
  expect(collectLeaves(restored.layout)[0]).toMatchObject({ accountId: 'profile-a', poolId: 'pool-1' })
  const bad = { ...snapshot, layout: { ...(snapshot.layout as object), poolId: 7 }, accountSelections: { 'claude-code': { mode: 'pool' } } }
  const reloaded = fromSaved(readSaved(storage(JSON.stringify({ version: 1, workspaces: [bad] })))[0], () => crypto.randomUUID())
  expect(collectLeaves(reloaded.layout)[0].poolId).toBeUndefined()
  expect(reloaded.accountSelections).toBeUndefined()
  // A pane the host now runs with another agent leaves the Claude pool.
  const live = fromSaved(loaded, () => crypto.randomUUID(), () => ({ terminalId: 'ta', agentId: 'codex' }))
  expect(collectLeaves(live.layout)[0].poolId).toBeUndefined()
})

it('keeps the build-priority opt-out across storage', () => {
  const snapshot = toSaved({ ...workspace, normalBuildPriority: true }, 'default', 20)!
  const loaded = readSaved(storage(JSON.stringify({ version: 1, workspaces: [snapshot] })))[0]
  expect(fromSaved(loaded, () => crypto.randomUUID()).normalBuildPriority).toBe(true)
  expect(toSaved(workspace, 'default', 20)!.normalBuildPriority).toBeUndefined()
})

describe('open on startup', () => {
  const entry = (id: string, updatedAt: number): SavedWorkspace => ({ ...saved(), id, updatedAt })
  it('pinIfNew pins a first-seen entry at the end and leaves known ones alone', () => {
    const list = setAutoOpen([entry('a', 2), entry('b', 1)], 'a', true)
    expect(pinIfNew(list, entry('c', 3)).autoOpen).toBe(1)
    expect(pinIfNew(list, entry('b', 3)).autoOpen).toBeUndefined()
    expect(pinIfNew(list, { ...entry('d', 3), autoOpen: 7 }).autoOpen).toBe(7)
  })
  it('pinIfNew skips ids already seen this run (evicted or forgotten) and stops at the cap', () => {
    expect(pinIfNew([], entry('gone', 1), new Set(['gone'])).autoOpen).toBeUndefined()
    let list: SavedWorkspace[] = []
    for (let i = 0; i < MAX_AUTO_PINNED + 3; i++) list = upsertSaved(list, pinIfNew(list, entry(`w${i}`, i)))
    expect(autoOpenList(list)).toHaveLength(MAX_AUTO_PINNED)
  })
  it('pinIfNew numbers past gaps with max+1', () => {
    const list = [{ ...entry('a', 2), autoOpen: 0 }, { ...entry('b', 1), autoOpen: 5 }]
    expect(pinIfNew(list, entry('c', 3)).autoOpen).toBe(6)
  })
  it('appends switched-on entries in order and renumbers on removal', () => {
    let list = [entry('a', 3), entry('b', 2), entry('c', 1)]
    list = setAutoOpen(list, 'c', true)
    list = setAutoOpen(list, 'a', true)
    list = setAutoOpen(list, 'b', true)
    expect(autoOpenList(list).map(w => w.id)).toEqual(['c', 'a', 'b'])
    list = setAutoOpen(list, 'c', false)
    expect(autoOpenList(list).map(w => [w.id, w.autoOpen])).toEqual([['a', 0], ['b', 1]])
    expect(list.find(w => w.id === 'c')).not.toHaveProperty('autoOpen')
  })
  it('moves an entry within the startup order and ignores moves past the ends', () => {
    let list = setAutoOpen(setAutoOpen([entry('a', 2), entry('b', 1)], 'a', true), 'b', true)
    list = moveAutoOpen(list, 'b', -1)
    expect(autoOpenList(list).map(w => w.id)).toEqual(['b', 'a'])
    expect(autoOpenList(moveAutoOpen(list, 'b', -1)).map(w => w.id)).toEqual(['b', 'a'])
  })
  it('keeps the flag when the live sync upserts a snapshot without it', () => {
    const list = setAutoOpen([entry('a', 1)], 'a', true)
    expect(upsertSaved(list, entry('a', 5))[0].autoOpen).toBe(0)
  })
  it('round-trips through storage and drops invalid values', () => {
    const on = { ...entry('a', 1), autoOpen: 0 }, bad = { ...entry('b', 2), autoOpen: 'yes' }
    const list = readSaved(storage(JSON.stringify({ version: 1, workspaces: [on, bad] })))
    expect(list.find(w => w.id === 'a')?.autoOpen).toBe(0)
    expect(list.find(w => w.id === 'b')).not.toHaveProperty('autoOpen')
  })
})

it('never evicts a workspace that opens on startup, however many newer ones are saved', () => {
  let list = setAutoOpen([{ ...saved(), id: 'pinned', updatedAt: 0 }], 'pinned', true)
  for (let i = 1; i <= 30; i++) list = upsertSaved(list, { ...saved(), id: `new-${i}`, updatedAt: i })
  expect(list).toHaveLength(24)
  expect(list.find(w => w.id === 'pinned')?.autoOpen).toBe(0)
  const raw = JSON.stringify({ version: 1, workspaces: list.concat([{ ...saved(), id: 'extra', updatedAt: 99 }]) })
  expect(readSaved(storage(raw)).some(w => w.id === 'pinned')).toBe(true)
})

describe('pane names (BUZ-5)', () => {
  it('round-trips a user-given name and drops invalid ones on read', () => {
    const named = workspace
    const leaves = collectLeaves(named.layout)
    const layout = updateLeaf(named.layout, leaves[0].id, { name: 'Backend' })
    const restored = fromSaved(toSaved({ ...named, layout }, 'powershell', 1)!, () => crypto.randomUUID())
    expect(collectLeaves(restored.layout)[0].name).toBe('Backend')
    const raw = JSON.stringify({ version: 1, workspaces: [toSaved({ ...named, layout: updateLeaf(layout, leaves[0].id, { name: '3' }) }, 'powershell', 1)] })
    const storage = { getItem: () => raw }
    expect(collectLeaves(fromSaved(readSaved(storage)[0], () => 'x').layout)[0].name).toBeUndefined()
  })

  it('round-trips a pane identity icon + color and drops invalid ones on read', () => {
    const leaves = collectLeaves(workspace.layout)
    const layout = updateLeaf(workspace.layout, leaves[0].id, { name: 'Reviewer', icon: 'bug', color: '#5865f2', headerTint: true })
    const raw = JSON.stringify({ version: 1, workspaces: [toSaved({ ...workspace, layout }, 'powershell', 1)] })
    const leaf = collectLeaves(fromSaved(readSaved({ getItem: () => raw })[0], () => crypto.randomUUID()).layout)[0]
    expect([leaf.name, leaf.icon, leaf.color, leaf.headerTint]).toEqual(['Reviewer', 'bug', '#5865f2', true])
    const bad = JSON.stringify({ version: 1, workspaces: [toSaved({ ...workspace, layout: updateLeaf(layout, leaves[0].id, { icon: 'evil text', color: 'red' }) }, 'powershell', 1)] })
    const dropped = collectLeaves(fromSaved(readSaved({ getItem: () => bad })[0], () => 'x').layout)[0]
    // A tint whose color was dropped has nothing to paint with.
    expect([dropped.icon, dropped.color, dropped.headerTint]).toEqual([undefined, undefined, undefined])
  })
})

it('keeps the original upload owner when restored with fresh pane and terminal ids', () => {
  const owner = crypto.randomUUID()
  const ws = { ...workspace, layout: { type: 'leaf' as const, id: owner, terminalId: 'live', agentId: 'codex' } }
  const snapshot = toSaved(ws, 'default', 1, true)!
  const restored = fromSaved(snapshot, () => crypto.randomUUID())
  const [leaf] = collectLeaves(restored.layout)
  expect(leaf.id).not.toBe(owner)
  expect(leaf.uploadOwner).toBe(owner)
  expect(savedLeavesOf(toSaved(restored, 'default', 2)!)[0].uploadOwner).toBe(owner)
})
