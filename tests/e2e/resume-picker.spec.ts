import { expect, test } from '@playwright/test'

const id = '11111111-2222-4333-8444-555555555555'

for (const mode of ['shared', 'unknown', 'changed', 'open', 'failed transfer', 'bad copy', 'verified copy']) {
  test('resume picker on Pro – ' + mode, async ({ page }) => {
    await page.goto('/tests/fixtures/app.html?welcome=1')
    await expect(page.getByRole('heading', { name: 'Compose' })).toBeVisible()
    await page.evaluate(async ({ id, mode }) => {
      const f = (window as any).fixture
      f.accounts.push({ id: 'pro', name: 'Pro', agentId: 'claude-code', configDir: '/accounts/pro' })
      await f.useAgentAccountsStore.getState().refresh()
      const row = { agentId: 'claude-code', cwd: '/project', updatedAtMs: Date.now(), title: 'Menu performance',
        sessionId: id, accountId: mode === 'unknown' ? undefined : 'pro', sharedAccounts: [null, 'pro'],
        ownerUnknown: mode === 'unknown', revision: mode === 'changed' ? 'stale' : 'current' }
      if (mode === 'failed transfer' || mode.endsWith('copy') || mode === 'unknown') row.sharedAccounts = ['pro']
      if (mode.endsWith('copy')) f.transcript = id
      if (mode === 'verified copy') f.verifiedCopy = id
      f.resumeRows = [row, { ...row, sessionId: '22222222-2222-4333-8444-555555555555',
        title: 'Other conversation', accountId: undefined, sharedAccounts: undefined }]
      if (mode === 'open') f.useAppStore.getState().createWorkspace({
        cwd: '/project', terminalCount: 0, agentIds: [], resumePanes: [row]
      })
    }, { id, mode })
    if (mode === 'open') await page.getByRole('button', { name: 'New workspace', exact: true }).first().click()
    await page.getByPlaceholder('Choose a folder…').fill('/project')
    await page.getByRole('button', { name: /Search all sessions/ }).click()
    const dialog = page.getByRole('dialog', { name: 'Resume sessions' })
    const filter = dialog.getByLabel('Session account')
    await expect(filter).toHaveValue('all')
    await expect(dialog.getByText('Other conversation')).toBeVisible()
    await filter.selectOption('pro')
    await expect(dialog.getByText('Other conversation')).toHaveCount(0)
    if (mode === 'open') {
      await dialog.getByRole('button', { name: /Go to pane/ }).click()
      await expect(page.getByRole('heading', { name: 'Compose' })).toHaveCount(0)
      await expect.poll(() => page.evaluate(() => (window as any).fixture.counters.created)).toBe(1)
      return
    }
    await dialog.getByText('Menu performance').click()
    const target = dialog.getByLabel('Open in subscription')
    await expect(target).toHaveValue(mode === 'unknown' ? 'choose' : 'pro')
    if (mode === 'unknown') {
      await expect(target.locator('option[value=""]')).toHaveCount(0)
      await target.selectOption('pro')
    }
    if (mode === 'failed transfer' || mode.endsWith('copy')) await target.selectOption('')
    await dialog.getByRole('button', { name: 'Done' }).click()
    if (['unknown', 'failed transfer', 'bad copy', 'verified copy'].includes(mode)) {
      await expect(page.getByRole('button', { name: /^Create workspace/ })).toBeDisabled()
      await page.getByLabel(/I agree to share/).check()
    }
    await page.getByRole('button', { name: /^Create workspace/ }).click()
    if (mode === 'failed transfer') {
      await expect(page.getByText(/Could not copy a session/)).toBeVisible()
      expect(await page.evaluate(() => (window as any).fixture.counters.created)).toBe(0)
      return
    }
    if (mode === 'changed' || mode === 'bad copy') {
      await expect(page.getByText(/Session changed or unavailable/)).toBeVisible()
      expect(await page.evaluate(() => (window as any).fixture.counters.created)).toBe(0)
      return
    }
    if (mode === 'verified copy') {
      await expect.poll(() => page.evaluate(id => (window as any).fixture.counters.spawns.some(
        (s: any) => s.initialCommand?.includes(id) && !s.accountId), id)).toBe(true)
      expect(await page.evaluate(() => (window as any).fixture.counters.transfers)).toEqual([id + ':pro->default'])
      return
    }
    await expect.poll(() => page.evaluate(id => (window as any).fixture.counters.spawns.find(
      (s: any) => s.initialCommand?.includes(id))?.accountId, id)).toBe('pro')
    expect(await page.evaluate(() => (window as any).fixture.counters.transfers)).toEqual([])
  })
}
