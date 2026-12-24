import { expect, test, type Page } from '@playwright/test'

const request = {
  taskId: 'original', agent: 'Codex', pane: 'pane-1', cwd: 'C:\\my project\\test',
  kind: 'test', command: 'echo  <value> && echo   secret  ', priority: 'BelowNormal',
  maxRunMinutes: 10, waitMinutes: 20, noRebalance: true, urgent: false,
  expiresInSeconds: 100
}

async function offer(page: Page, ...requests: typeof request[]): Promise<void> {
  await page.evaluate(rows => { (window as any).fixture.tasks.requests = rows; document.dispatchEvent(new Event('visibilitychange')) }, requests)
}

async function decisions(page: Page): Promise<object[]> {
  return page.evaluate(() => (window as any).fixture.tasks.decisions)
}

async function review(page: Page, urgent = false): Promise<void> {
  await offer(page, { ...request, urgent })
  const title = page.getByRole('button', { name: 'Tasks', exact: true })
  await expect(title).toHaveAttribute('title', '1 task awaiting approval')
  await title.click()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Deny' })).toBeFocused()
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'platform', { value: 'Win32' }))
  await page.goto('/tests/fixtures/app.html?welcome=1')
  await expect(page.getByRole('button', { name: 'Tasks', exact: true })).toBeVisible()
})

test('badge leaves focus and private data alone, review renders the exact request and approves once', async ({ page }) => {
  const focus = page.getByRole('button', { name: 'Routines', exact: true })
  await focus.focus()
  const long = { ...request, command: request.command + 'z'.repeat(2500) + '  ' }
  await offer(page, long)
  const title = page.getByRole('button', { name: 'Tasks', exact: true })
  await expect(title).toHaveAttribute('title', '1 task awaiting approval')
  await expect(focus).toBeFocused()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(await page.locator('body').textContent()).not.toContain('echo  <value>')
  await title.click()
  expect(await page.locator('body').textContent()).not.toContain('echo  <value>')
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Review task request' })
  await expect(dialog.getByRole('button', { name: 'Deny' })).toBeFocused()
  expect(await dialog.locator('pre').textContent()).toEqual(long.command)
  expect(await dialog.locator('code').textContent()).toEqual(request.cwd)
  await expect(dialog).toContainText('Run up to 10 min')
  await expect(dialog).toContainText('Wait up to 20 min')
  await expect(dialog).toContainText('Fixed P-cores')
  await expect(dialog).toContainText('Below normal priority')
  await expect(dialog).toContainText('outside the CLI sandbox')
  await page.setViewportSize({ width: 440, height: 480 })
  expect(await dialog.locator('pre').evaluate(el => el.scrollWidth <= el.clientWidth && getComputedStyle(el).whiteSpace === 'break-spaces')).toBe(true)
  const approve = dialog.getByRole('button', { name: 'Approve once' })
  await approve.focus()
  await page.keyboard.press('Enter')
  await approve.evaluate(node => (node as HTMLButtonElement).click())
  expect(await decisions(page)).toEqual([])
  await approve.click()
  await expect(dialog).toHaveCount(0)
  expect(await decisions(page)).toEqual([{ taskId: request.taskId, approve: true, leadConfirmed: false }])
  await expect(page.getByRole('status').filter({ hasText: 'Approved once' })).toBeVisible()
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(request.command)
})

test('urgent approval requires explicit human lead signoff', async ({ page }) => {
  await review(page, true)
  const approve = page.getByRole('button', { name: 'Approve once' })
  await expect(approve).toBeDisabled()
  await page.getByRole('checkbox', { name: /lead authorization/ }).check()
  await approve.click()
  expect(await decisions(page)).toEqual([{ taskId: request.taskId, approve: true, leadConfirmed: true }])
})

test('Escape and backdrop deny only the reviewed request', async ({ page }) => {
  await review(page, true)
  await page.keyboard.press('Escape')
  const second = { ...request, taskId: 'next', pane: 'pane-2' }
  await offer(page, second)
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Review task request' })).toContainText('pane-2')
  await page.mouse.click(10, 10)
  expect(await decisions(page)).toEqual([request, second].map(({ taskId }) =>
    ({ taskId, approve: false, leadConfirmed: false })))
})

test('replaced review loses approval and never switches itself to another command', async ({ page }) => {
  await review(page)
  await offer(page, { ...request, command: 'echo changed' }, { ...request, taskId: 'other', command: 'echo another' })
  const dialog = page.getByRole('dialog', { name: 'Review task request' })
  await expect(dialog).toContainText('no longer available')
  await expect(dialog.getByRole('button', { name: 'Approve once' })).toHaveCount(0)
  await expect(dialog.locator('pre')).toHaveCount(0)
  await page.keyboard.press('Escape')
  expect(await decisions(page)).toEqual([])
})

test('failed decision stays unconfirmed and is never retried implicitly', async ({ page }) => {
  await review(page)
  await page.evaluate(() => { (window as any).fixture.tasks.failDecision = true })
  await page.getByRole('button', { name: 'Deny' }).click()
  await expect(page.getByText('Decision unconfirmed.', { exact: false })).toBeVisible()
  await offer(page, request, { ...request, taskId: 'other', pane: 'pane-2' })
  await expect(page.getByText('Pane pane-2', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Review', exact: true })).toHaveCount(1)
  expect(await decisions(page)).toHaveLength(1)
})

test('foreground check and expiry prevent stale approval', async ({ page }) => {
  await review(page)
  await page.evaluate(() => { document.hasFocus = () => false })
  await page.getByRole('button', { name: 'Approve once' }).click()
  expect(await decisions(page)).toEqual([])
  await offer(page, { ...request, expiresInSeconds: 1 })
  const dialog = page.getByRole('dialog', { name: 'Review task request' })
  await expect(dialog).toContainText('no longer available')
  await expect(dialog.locator('pre')).toHaveCount(0)
  expect(await decisions(page)).toEqual([])
})
