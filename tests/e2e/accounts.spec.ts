import { expect, test } from '@playwright/test'

test('profile management drives account-aware composition and isolated login', async ({ page }) => {
  await page.goto('/tests/fixtures/app.html?welcome=1')
  await expect(page.getByRole('heading', { name: 'Compose' })).toBeVisible()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Accounts', exact: true }).click()
  await page.getByRole('button', { name: 'Add account', exact: true }).click()
  await page.getByRole('button', { name: /^Claude Code/ }).click()
  await page.getByRole('textbox', { name: 'Account name', exact: true }).fill('Team account')
  await page.getByRole('button', { name: 'Continue & log in', exact: true }).click()
  // The wizard saves the profile and opens its login pane in one step.
  await expect(page.getByRole('dialog', { name: 'Settings', exact: true })).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => (window as any).fixture.counters.created)).toBe(1)
  const profile = await page.evaluate(() => (window as any).fixture.accounts[0])
  expect(Object.keys(profile).sort()).toEqual(['agentId', 'configDir', 'id', 'name'])
  expect(await page.evaluate(() => (window as any).fixture.counters.spawns.at(-1))).toMatchObject({ accountId: profile.id, agentId: 'claude-code', initialCommand: 'claude auth login' })
  await page.getByRole('button', { name: 'New workspace', exact: true }).first().click()
  await page.getByRole('button', { name: '4', exact: true }).click()
  await page.getByRole('spinbutton', { name: 'Claude Code count', exact: true }).fill('4')
  await page.getByRole('combobox', { name: 'Claude Code account', exact: true }).selectOption(profile.id)
  // Welcome no longer pre-fills the home folder (SWA-83): pick one first.
  await page.getByPlaceholder('Choose a folder…').fill('/project')
  await page.getByRole('button', { name: /^Create workspace/ }).click()
  await expect.poll(() => page.evaluate(() => (window as any).fixture.counters.created)).toBe(5)
  expect(await page.evaluate(() => (window as any).fixture.counters.spawns.slice(1).map((spawn: any) => spawn.accountId))).toEqual([profile.id, profile.id, profile.id, profile.id])
})

for (const mode of ['new pane', 'available transcript', 'missing transcript'] as const) {
  test(`a split pane inherits the workspace account and handles switching (${mode})`, async ({ page }) => {
    await page.goto('/tests/fixtures/app.html?welcome=1')
    await expect(page.getByRole('heading', { name: 'Compose' })).toBeVisible()
    await page.evaluate(async () => {
      const f = (window as any).fixture
      f.accounts.push({ id: 'claude-a', name: 'Alpha', agentId: 'claude-code', configDir: '/accounts/a' }, { id: 'claude-b', name: 'Beta', agentId: 'claude-code', configDir: '/accounts/b' })
      await f.useAgentAccountsStore.getState().refresh()
      const app = f.useAppStore.getState()
      app.createWorkspace({ cwd: '/project', terminalCount: 1, agentIds: ['claude-code'], accountIds: ['claude-b'], accountSelections: { 'claude-code': { mode: 'fixed', accountId: 'claude-b' } } })
      const ws = f.useAppStore.getState().workspaces[0]
      app.splitPane(ws.focusedLeafId, 'horizontal', 'claude-code')
    })
    await expect.poll(() => page.evaluate(() => (window as any).fixture.counters.spawns.map((s: any) => s.accountId))).toEqual(['claude-b', 'claude-b'])
    const sessionId = '11111111-2222-4333-8444-555555555555'
    const terminalId = await page.evaluate(({ mode, sessionId }) => {
      const ws = (window as any).fixture.useAppStore.getState().workspaces[0]
      const walk = (n: any): any[] => n.type === 'leaf' ? [n] : n.children.flatMap(walk)
      const leaf = walk(ws.layout).find((l: any) => l.id === ws.focusedLeafId)
      const f = (window as any).fixture
      if (mode === 'available transcript') f.transcript = sessionId
      if (mode !== 'new pane') f.useAppStore.getState().recordPaneSession(leaf.terminalId, 'claude-code', sessionId)
      return leaf.terminalId
    }, { mode, sessionId })
    await page.getByRole('button', { name: 'Account: Beta', exact: true }).last().click()
    await page.getByRole('menuitem', { name: 'Alpha', exact: true }).click()
    if (mode === 'missing transcript') {
      await expect.poll(() => page.evaluate(id =>
        (window as any).fixture.usePendingSwitchStore.getState().error[id], terminalId)).toContain('Conversation unavailable')
      expect(await page.evaluate(() => (window as any).fixture.counters.killed)).toBe(0)
    } else {
      await expect.poll(() => page.evaluate(() => (window as any).fixture.counters.killed)).toBe(1)
    }
    const switched = await page.evaluate((id) => {
      const ws = (window as any).fixture.useAppStore.getState().workspaces[0]
      const walk = (n: any): any[] => n.type === 'leaf' ? [n] : n.children.flatMap(walk)
      return walk(ws.layout).find((l: any) => l.terminalId === id)
    }, terminalId)
    expect(switched.accountId).toBe(mode === 'missing transcript' ? 'claude-b' : 'claude-a')
    expect(switched.sessionId).toBe(mode === 'missing transcript' ? sessionId : undefined)
    expect(switched.resumeSessionId).toBe(mode === 'available transcript' ? sessionId : undefined)
    expect(await page.evaluate(() => (window as any).fixture.counters.transfers))
      .toEqual(mode === 'new pane' ? [] : [`${sessionId}:claude-b->claude-a`])
  })
}

// What the CLI reports: `session` at start, `working` with the first prompt.
for (const source of ['account', 'pool'] as const) for (const turn of [false, true]) {
  test(`${source} switch of a live Claude pane, ${turn ? 'after a turn' : 'before its first turn'}`, async ({ page }) => {
    await page.goto('/tests/fixtures/app.html?welcome=1')
    await expect(page.getByRole('heading', { name: 'Compose' })).toBeVisible()
    const sessionId = '11111111-2222-4333-8444-555555555555'
    const terminalId = await page.evaluate(async ({ source, turn, sessionId }) => {
      const f = (window as any).fixture
      f.accounts.push({ id: 'claude-a', name: 'Alpha', agentId: 'claude-code', configDir: '/accounts/a' }, { id: 'claude-b', name: 'Beta', agentId: 'claude-code', configDir: '/accounts/b' })
      await f.useAgentAccountsStore.getState().refresh()
      if (source === 'pool') {
        f.pools.push({ id: 'pool', name: 'Team pool', provider: 'claude-code', members: ['claude-b', 'claude-a'], threshold: 90, whenExhausted: 'resume' })
        await f.useAccountPoolStore.getState().refresh()
      }
      const app = f.useAppStore.getState()
      app.createWorkspace({ cwd: '/project', terminalCount: 1, agentIds: ['claude-code'], accountIds: ['claude-b'], accountSelections: { 'claude-code': { mode: 'fixed', accountId: 'claude-b' } } })
      const leaf = f.useAppStore.getState().workspaces[0].layout
      if (source === 'pool') app.setPanePool(leaf.id, 'pool')
      if (turn) f.transcript = sessionId
      return leaf.terminalId
    }, { source, turn, sessionId })
    await expect.poll(() => page.evaluate(() => (window as any).fixture.counters.spawns.length)).toBe(1)
    await page.evaluate(async ({ terminalId, sessionId, turn }) => {
      const f = (window as any).fixture
      const hook = (signal: string) => f.emit('agent:hook', { terminalId, signal, atMs: Date.now() })
      await f.emit('agent:session', { terminalId, spawnId: 'live-' + terminalId, agentId: 'claude-code', sessionId, atMs: Date.now(), fresh: true })
      if (turn) await hook('working')
      await hook('idle')
    }, { terminalId, sessionId, turn })
    // Both sources switch at once only from a settled idle.
    await expect.poll(() => page.evaluate(id => {
      const state = (window as any).fixture.useAgentStateStore.getState().byId[id]
      return state?.state === 'idle' && Date.now() - state.sinceMs > 1_600
    }, terminalId), { timeout: 15_000 }).toBe(true)
    await page.getByRole('button', { name: /^Account: / }).last().click()
    await page.getByRole('menuitem', { name: source === 'pool' ? 'Switch now to Alpha' : 'Alpha', exact: true }).click()
    await expect.poll(() => page.evaluate(() => (window as any).fixture.counters.killed)).toBe(1)
    // The real respawn resets the detector; the outcome must survive that.
    await expect.poll(() => page.evaluate(() => (window as any).fixture.poolLines.map((l: any) => l.event))).toEqual(['queued', 'switched'])
    const { leaf, log, error } = await page.evaluate(id => {
      const f = (window as any).fixture
      return { leaf: f.useAppStore.getState().workspaces[0].layout, log: f.poolLines.at(-1), error: f.usePendingSwitchStore.getState().error[id] }
    }, terminalId)
    expect(leaf.accountId).toBe('claude-a')
    expect(leaf.resumeSessionId).toBe(turn ? sessionId : undefined)
    expect(error).toBeUndefined()
    expect(log.fresh).toBe(turn ? undefined : true)
    expect(log.source).toBe(source === 'pool' ? undefined : 'user')
    if (source === 'pool' && !turn) {
      await page.getByRole('button', { name: /^Notifications/ }).click()
      await expect(page.getByText('Account pool: moved from Beta to Alpha')).toBeVisible()
    }
  })
}

test('a Claude pane that outlived an app restart keeps its pool and switches without another message', async ({ page }) => {
  await page.goto('/tests/fixtures/app.html?welcome=1')
  await expect(page.getByRole('heading', { name: 'Compose' })).toBeVisible()
  const sessionId = '11111111-2222-4333-8444-555555555555'
  await page.evaluate(async sessionId => {
    const f = (window as any).fixture
    f.accounts.push({ id: 'claude-a', name: 'Alpha', agentId: 'claude-code', configDir: '/accounts/a' }, { id: 'claude-b', name: 'Beta', agentId: 'claude-code', configDir: '/accounts/b' })
    await f.useAgentAccountsStore.getState().refresh()
    f.pools.push({ id: 'pool', name: 'Team pool', provider: 'claude-code', members: ['claude-b', 'claude-a'], threshold: 90, whenExhausted: 'resume' },
      { id: 'other', name: 'Other pool', provider: 'claude-code', members: ['claude-a'], threshold: 90, whenExhausted: 'resume' })
    await f.useAccountPoolStore.getState().refresh()
    const leaf = { type: 'leaf', agentId: 'claude-code', shellId: 'default', cwd: '/project', accountId: 'claude-b', poolId: 'pool', sessionId, terminalId: 'survivor' }
    // Started with another conversation than the one that is open by now.
    f.useAppStore.getState().restoreWorkspace({ id: 'saved', name: 'Back', cwd: '/project', layout: leaf, worktreeMode: false, updatedAt: 1 },
      () => ({ terminalId: 'survivor', agentId: 'claude-code', cwd: '/project', accountId: 'claude-b', sessionId: '99999999-2222-4333-8444-555555555555' }))
  }, sessionId)
  const leaf = () => page.evaluate(() => (window as any).fixture.useAppStore.getState().workspaces[0].layout)
  await expect.poll(() => page.evaluate(() => (window as any).fixture.counters.spawns.length)).toBe(1)
  expect(await leaf()).toMatchObject({ unverifiedSession: true, poolId: 'pool' })
  // Too early: both picks are refused, and neither costs the pane its pool.
  for (const name of ['Alpha', 'Other pool']) {
    await page.getByRole('button', { name: /^Account: / }).last().click()
    await page.getByRole('menuitem', { name, exact: true }).click()
    await expect.poll(() => page.evaluate(() => Object.keys((window as any).fixture.usePendingSwitchStore.getState().error))).toEqual(['survivor'])
    await page.evaluate(() => (window as any).fixture.usePendingSwitchStore.getState().dismissError('survivor'))
    expect(await leaf()).toMatchObject({ accountId: 'claude-b', poolId: 'pool' })
  }
  await page.evaluate(async sessionId => {
    const f = (window as any).fixture
    f.liveSession = f.transcript = sessionId
    await f.emit('agent:hook', { terminalId: 'survivor', signal: 'idle', atMs: Date.now() })
  }, sessionId)
  await expect.poll(async () => (await leaf()).sessionId, { timeout: 15_000 }).toBe(sessionId)
  expect(await leaf()).toMatchObject({ poolId: 'pool' })
  await expect.poll(() => page.evaluate(() => {
    const state = (window as any).fixture.useAgentStateStore.getState().byId.survivor
    return state?.state === 'idle' && Date.now() - state.sinceMs > 1_600
  }), { timeout: 15_000 }).toBe(true)
  await page.getByRole('button', { name: /^Account: / }).last().click()
  await page.getByRole('menuitem', { name: 'Alpha', exact: true }).click()
  await expect.poll(async () => (await leaf()).accountId, { timeout: 15_000 }).toBe('claude-a')
  expect((await leaf()).resumeSessionId).toBe(sessionId)
})

test('removed account restores fresh with warning and retains no wrong-account session', async ({ page }) => {
  await page.goto('/tests/fixtures/app.html?welcome=1')
  await expect(page.getByRole('heading', { name: 'Compose' })).toBeVisible()
  await page.evaluate(async () => {
    const account = { id: 'profile-test', name: 'Test', agentId: 'codex', configDir: '/accounts/test' }
    ;(window as any).fixture.accounts.push(account)
    const app = (window as any).fixture.useAppStore.getState()
    app.createWorkspace({ cwd: '/project', terminalCount: 1, agentIds: ['codex'], accountIds: [account.id] })
    const workspace = (window as any).fixture.useAppStore.getState().workspaces[0]
    app.renameWorkspace(workspace.id, 'Account conversation')
    app.recordPaneSession(workspace.layout.terminalId, 'codex', '11111111-2222-4333-8444-555555555555')
    app.closeWorkspace(workspace.id)
    ;(window as any).fixture.accounts.splice(0)
  })
  await page.getByRole('button', { name: 'Open saved workspace Account conversation', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('saved account is no longer available')
  const spawn = await page.evaluate(() => (window as any).fixture.counters.spawns.at(-1))
  expect(spawn.accountId).toBeUndefined()
  expect(spawn.initialCommand).not.toContain('resume')
})
