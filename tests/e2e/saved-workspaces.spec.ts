import { test, expect, type Page } from '@playwright/test'

const key = 'swarmterm-saved-workspaces'
const sessionIds = [1, 2, 3, 4].map(n => `${String(n).repeat(8)}-2222-4333-8444-555555555555`)
const fixtureUrl = '/tests/fixtures/app.html?welcome=1'

async function createFour(page: Page) {
  await page.evaluate(() => {
    const app = (window as any).fixture.useAppStore.getState()
    app.createWorkspace({ cwd: '/project', terminalCount: 4, agentIds: ['claude-code', 'claude-code', 'codex', 'codex'], worktreeMode: true, paneWorktrees: [null, { path: '/worktree', branch: 'feature' }, null, null] })
    const ws = (window as any).fixture.useAppStore.getState().workspaces[0]
    app.renameWorkspace(ws.id, 'My swarm')
    app.resizeSplitNode(ws.layout.id, [33, 67])
  })
  await expect.poll(() => page.evaluate(() => (window as any).fixture.counters.created)).toBe(4)
  await page.evaluate(async ids => {
    const f = (window as any).fixture
    const leaves = (n: any): any[] => n.type === 'leaf' ? [n] : n.children.flatMap(leaves)
    const panes = leaves(f.useAppStore.getState().workspaces[0].layout)
    for (let i = 0; i < panes.length; i++) await f.emit('agent:session', { terminalId: panes[i].terminalId, agentId: panes[i].agentId, spawnId: 'live-' + panes[i].terminalId, sessionId: ids[i], atMs: Date.now() })
  }, sessionIds)
  await expect.poll(() => page.evaluate(() => (window as any).fixture.useAppStore.getState().workspaces[0].layout.children.flatMap((n: any) => n.children).filter((n: any) => n.sessionId).length)).toBe(4)
}

test.beforeEach(async ({ page }) => { await page.goto(fixtureUrl); await expect(page.getByRole('heading', { name: 'Compose' })).toBeVisible() })

async function startupSettings(page: Page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  await dialog.getByRole('button', { name: 'Workspaces' }).click()
  return dialog
}

test('startup restores open workspaces after pins, with pane sessions and focus', async ({ page }) => {
  await createFour(page)
  await page.evaluate(() => {
    const store = (window as any).fixture.useAppStore
    const app = store.getState()
    for (const name of ['Pinned', 'Extra', 'Closed']) {
      app.createWorkspace({ name, cwd: '/project', terminalCount: 1, agentIds: ['terminal'] })
    }
    const [swarm, , extra, closed] = store.getState().workspaces
    app.closeWorkspace(closed.id)
    app.moveWorkspace(extra.id, swarm.id)
    app.setActiveWorkspace(swarm.id)
    app.setFocusedLeaf(swarm.layout.children[1].children[1].id)
  })
  const settings = await startupSettings(page)
  await settings.getByRole('checkbox', { name: 'Open Pinned on startup' }).check()
  await page.reload()
  await page.waitForFunction(() => !!(window as any).fixture)
  await expect.poll(() => page.evaluate(() => {
    const { counters, useAppStore } = (window as any).fixture
    const { workspaces, activeWorkspaceId } = useAppStore.getState()
    const active = workspaces.find((w: any) => w.id === activeWorkspaceId)
    return {
      names: workspaces.map((w: any) => w.name), active: active?.name,
      focused: active?.focusedLeafId === active?.layout.children?.[1].children?.[1].id,
      sizes: active?.layout.sizes, panes: counters.created,
    }
  })).toEqual({ names: ['Pinned', 'Extra', 'My swarm'], active: 'My swarm', focused: true, sizes: [33, 67], panes: 6 })
  const commands = await page.evaluate(() => (window as any).fixture.counters.spawns.map((s: any) => s.initialCommand))
  for (const id of sessionIds) expect(commands).toContainEqual(expect.stringContaining(id))
})

test('startup without pins respects closing a pane and then the last workspace', async ({ page }) => {
  await page.evaluate(() => {
    const app = (window as any).fixture.useAppStore.getState()
    const { paneId } = app.createWorkspace({ name: 'Split', cwd: '/project', terminalCount: 2, agentIds: ['terminal', 'codex'] })
    app.closePane(paneId)
  })
  await page.reload()
  await expect.poll(() => page.evaluate(() => (window as any).fixture?.counters.created)).toBe(1)
  const remaining = await page.evaluate(() => {
    const app = (window as any).fixture.useAppStore.getState()
    const ws = app.workspaces[0]
    app.closeWorkspace(ws.id)
    return [ws.name, ws.layout.type, ws.layout.agentId]
  })
  expect(remaining).toEqual(['Split', 'leaf', 'codex'])
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Compose' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Open saved workspace Split' })).toBeVisible()
  expect(await page.evaluate(() => (window as any).fixture.counters.created)).toBe(0)
})

test('startup hides Compose until the only workspace fails inspection', async ({ page }) => {
  await page.evaluate(() => {
    const app = (window as any).fixture.useAppStore.getState()
    app.createWorkspace({ name: 'Unavailable', cwd: '/project', terminalCount: 1, agentIds: ['terminal'] })
  })
  await page.goto(fixtureUrl + '&pauseInspection')
  await page.waitForFunction(() => !!(window as any).fixture?.finishInspection)
  const compose = page.getByRole('heading', { name: 'Compose' })
  await expect(compose).toHaveCount(0)
  await page.evaluate(() => {
    const fixture = (window as any).fixture
    delete fixture.files['/project']
    fixture.finishInspection()
  })
  await expect(compose).toBeVisible()
  await expect(page.getByRole('alert')).toContainText('Unavailable: Working folder is unavailable')
  expect(await page.evaluate(() => (window as any).fixture.counters.created)).toBe(0)
})

test('disabling session restore keeps startup pins across restarts', async ({ page }) => {
  await page.evaluate(() => {
    const app = (window as any).fixture.useAppStore.getState()
    for (const name of ['Always', 'Once']) app.createWorkspace({ name, cwd: '/project', terminalCount: 1, agentIds: ['terminal'] })
  })
  const settings = await startupSettings(page)
  const restore = settings.getByRole('checkbox', { name: 'Restore previous session on startup' })
  await expect(restore).toBeChecked()
  await settings.getByRole('checkbox', { name: 'Open Always on startup' }).check()
  await restore.uncheck()
  await page.reload()
  await expect.poll(() => page.evaluate(() => (window as any).fixture?.counters.created)).toBe(1)
  await startupSettings(page)
  await expect(restore).not.toBeChecked()
  expect(await page.evaluate(() => (window as any).fixture.useAppStore.getState().workspaces.map((w: any) => w.name))).toEqual(['Always'])
})

test('reload restores four exact conversations, layout and worktree without hook respawns', async ({ page }) => {
  await createFour(page)
  const original = await page.evaluate(() => (window as any).fixture.useAppStore.getState().workspaces[0])
  expect(await page.evaluate(() => (window as any).fixture.counters.created)).toBe(4)
  await page.evaluate(() => { const s = (window as any).fixture.useAppStore.getState(); s.closeWorkspace(s.workspaces[0].id) })
  await expect(page.getByRole('button', { name: 'Open saved workspace My swarm' })).toBeVisible()
  expect(await page.evaluate(k => JSON.parse(localStorage.getItem(k)!).workspaces[0].layout.sizes, key)).toEqual(original.layout.sizes)
  await page.reload()
  await page.getByRole('button', { name: 'Open saved workspace My swarm' }).click()
  await expect.poll(() => page.evaluate(() => (window as any).fixture.counters.created)).toBe(4)
  const spawns = await page.evaluate(() => (window as any).fixture.counters.spawns)
  expect(spawns.map((s: any) => s.initialCommand)).toEqual(sessionIds.map((id, i) => i < 2 ? `claude --resume ${id} --permission-mode default` : `codex resume ${id} -s workspace-write -a on-request`))
  expect(spawns.map((s: any) => s.cwd)).toEqual(['/project', '/worktree', '/project', '/project'])
  const restored = await page.evaluate(() => (window as any).fixture.useAppStore.getState().workspaces[0])
  expect(restored.savedId).toBe(original.savedId)
  expect(restored.id).not.toBe(original.id)
  expect(restored.layout.id).not.toBe(original.layout.id)
  expect(restored.layout.sizes).toEqual(original.layout.sizes)
  expect(restored.worktreeMode).toBe(true)
  await page.evaluate(() => (window as any).fixture.useAppStore.getState().openWelcome())
  await page.getByRole('button', { name: 'Open saved workspace My swarm' }).click()
  expect(await page.evaluate(() => (window as any).fixture.useAppStore.getState().workspaces.length)).toBe(1)
  expect(await page.evaluate(() => (window as any).fixture.counters.created)).toBe(4)
})

test('rename and forget leave the live terminals running and prevent re-saving', async ({ page }) => {
  await createFour(page)
  await expect.poll(() => page.evaluate(k => JSON.parse(localStorage.getItem(k) ?? '{"workspaces":[]}').workspaces.length, key)).toBe(1)
  await page.evaluate(() => (window as any).fixture.useAppStore.getState().openWelcome())
  await page.getByRole('button', { name: 'Rename saved workspace My swarm' }).click()
  await page.getByRole('textbox', { name: 'Rename My swarm' }).fill('Renamed swarm')
  await page.getByRole('textbox', { name: 'Rename My swarm' }).press('Enter')
  await page.getByRole('button', { name: 'Rename saved workspace Renamed swarm' }).click()
  await page.getByRole('textbox', { name: 'Rename Renamed swarm' }).fill('Cancelled name')
  await page.getByRole('textbox', { name: 'Rename Renamed swarm' }).press('Escape')
  await expect(page.getByRole('button', { name: 'Open saved workspace Renamed swarm' })).toBeVisible()
  await page.getByRole('button', { name: 'Forget saved workspace Renamed swarm' }).click()
  await expect(page.getByRole('region', { name: 'Saved workspaces' })).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).fixture.counters.killed)).toBe(0)
  await page.evaluate(() => { const app = (window as any).fixture.useAppStore.getState(); app.renameWorkspace(app.workspaces[0].id, 'Still live'); app.closeWorkspace(app.workspaces[0].id) })
  expect(await page.evaluate(k => JSON.parse(localStorage.getItem(k)!).workspaces, key)).toEqual([])
  await page.reload()
  await expect(page.getByRole('region', { name: 'Saved workspaces' })).toHaveCount(0)
})

test('missing root aborts; missing worktree, session and CLI degrade with visible warnings', async ({ page }) => {
  await createFour(page)
  await page.evaluate(() => { const app = (window as any).fixture.useAppStore.getState(); app.closeWorkspace(app.workspaces[0].id) })
  await page.reload()
  await expect(page.getByRole('button', { name: 'Open saved workspace My swarm' })).toBeVisible()
  await page.evaluate(() => { delete (window as any).fixture.files['/project'] })
  await page.getByRole('button', { name: 'Open saved workspace My swarm' }).click()
  await expect(page.getByRole('alert')).toContainText('Working folder is unavailable')
  expect(await page.evaluate(() => (window as any).fixture.counters.created)).toBe(0)
  await page.reload()
  await expect(page.getByRole('button', { name: 'Open saved workspace My swarm' })).toBeVisible()
  await page.evaluate(id => { const f = (window as any).fixture; delete f.files['/worktree']; f.missingSessions.add(id); f.unavailableAgents.add('codex') }, sessionIds[0])
  await page.getByRole('button', { name: 'Open saved workspace My swarm' }).click()
  await expect.poll(() => page.evaluate(() => (window as any).fixture.counters.created)).toBe(4)
  await expect(page.getByRole('alert')).toContainText('missing pane folder')
  await expect(page.getByRole('alert')).toContainText('session is no longer available')
  await expect(page.getByRole('alert')).toContainText('unavailable agent')
  const spawns = await page.evaluate(() => (window as any).fixture.counters.spawns)
  expect(spawns.map((s: any) => s.cwd)).toEqual(Array(4).fill('/project'))
  expect(spawns.map((s: any) => s.initialCommand)).toEqual(['claude --permission-mode default', 'claude --permission-mode default', undefined, undefined])
})

test('deployment reattaches both same-name workspaces even with ordinary session restore off', async ({ page }) => {
  await page.evaluate(k => {
    const workspaces = ['pinned', 'active', 'closed'].map((id, i) => ({
      id, name: 'claude', cwd: '/project', updatedAt: i, worktreeMode: false,
      ...(i === 0 && { autoOpen: 0 }),
      layout: { type: 'leaf', cwd: '/project', shellId: 'default', agentId: 'codex', terminalId: 'term-' + id },
    }))
    localStorage.setItem(k, JSON.stringify({ version: 1, workspaces }))
    localStorage.setItem('swarmterm-open-workspaces-v1', JSON.stringify({ ids: ['pinned', 'active'], active: 'active' }))
    localStorage.setItem('swarmterm-workspace-session', JSON.stringify({ version: 1, disabled: true }))
    sessionStorage.setItem('fixture-deployment', JSON.stringify(workspaces.slice(0, 2).map(w => ({
      terminalId: w.layout.terminalId, spawnId: 'live-' + w.layout.terminalId,
      cwd: w.cwd, pid: 1, meta: { agentId: w.layout.agentId },
    }))))
  }, key)
  await page.reload()
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem('fixture-restored') ?? 'null')))
    .toMatchObject({ nonce: 'test-request', workspaces: 2, panes: 2 })
  const tabs = () => page.evaluate(() => {
    const s = (window as any).fixture.useAppStore.getState()
    return s.workspaces.map((w: any) => [w.savedId, w.id === s.activeWorkspaceId])
  })
  expect(await tabs()).toEqual([['pinned', false], ['active', true]])
  await page.evaluate(() => sessionStorage.removeItem('fixture-deployment'))
  await page.reload()
  await page.waitForFunction(() => !!(window as any).fixture)
  await expect.poll(tabs).toEqual([['pinned', true]])
})

test('delayed session and usage events cannot attach to a new spawn or another provider', async ({ page }) => {
  await createFour(page)
  const result = await page.evaluate(async () => {
    const f = (window as any).fixture
    const leaves = () => f.useAppStore.getState().workspaces[0].layout.children.flatMap((n: any) => n.children)
    const claude = leaves().find((l: any) => l.agentId === 'claude-code')
    const codex = leaves().find((l: any) => l.agentId === 'codex')
    const old = { terminalId: claude.terminalId, identity: 'a'.repeat(64), spawnId: 'old', atMs: Date.now() - 10 }
    await f.emit('agent:session', { ...old, agentId: 'claude-code', sessionId: '99999999-2222-4333-8444-555555555555' })
    // The CLI has logged in again on the same spawn. The fixture's native
    // credentials now report A, while the renderer still remembers C.
    const previous = 'c'.repeat(64)
    f.useAgentAccountsStore.setState({ statuses: { 'claude-code:': { state: 'connected', identity: previous } } })
    await f.emit('agent:usage', { ...old, spawnId: 'live-' + claude.terminalId, fiveHour: { pct: 89.5 } })
    await f.emit('agent:usage', { ...old, atMs: Date.now(), fiveHour: { pct: 98 } })
    await f.emit('agent:usage', { terminalId: codex.terminalId, spawnId: 'live-' + codex.terminalId, atMs: Date.now(), fiveHour: { pct: 99 } })
    return { previous, terminalId: claude.terminalId,
      unchanged: leaves().find((l: any) => l.terminalId === claude.terminalId).sessionId === claude.sessionId }
  })
  expect(result.unchanged).toBe(true)
  const usage = () => page.evaluate(() =>
    JSON.parse(localStorage.getItem('swarmterm.accountUsage') ?? '{}')['claude-code:']?.fiveHour?.pct)
  await expect.poll(usage).toBe(89.5)
  await page.evaluate(async ({ previous, terminalId }) => {
    await (window as any).fixture.emit('agent:usage', { terminalId, spawnId: 'live-' + terminalId,
      identity: previous, atMs: Date.now(), fiveHour: { pct: 100 } })
  }, result)
  await expect.poll(() => page.evaluate(() =>
    (window as any).fixture.useAgentAccountsStore.getState().checkingStatus('claude-code:'))).toBe(false)
  expect(await usage()).toBe(89.5)
})
