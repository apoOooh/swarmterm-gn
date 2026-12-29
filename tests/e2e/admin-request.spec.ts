import { expect, test, type Page } from '@playwright/test'

const request = {
  id: 'request-1', ticket: 'ticket-1', label: 'test-box', target: 'someone@box.example', fingerprint: 'SHA256:x',
  reason: 'install nginx', pane: 'gone', idleMinutes: 120, attempts: 3, problem: null
}
const show = (page: Page, state: object) => page.evaluate(async next => {
  const { admin, emit } = (window as any).fixture
  Object.assign(admin.state, next)
  await emit('admin:changed')
}, state)
const typed = (page: Page): Promise<{ writes: string; answers: string[] }> => page.evaluate(() => {
  const { counters, admin } = (window as any).fixture
  return { writes: counters.writes.join(''), answers: admin.answers }
})
/** What a click on another pane, a jump to a waiting agent or a new pane does. */
const focusOtherPane = (page: Page) => page.evaluate(() => {
  const store = (window as any).fixture.useAppStore
  const leaves = (node: any): any[] => node.type === 'leaf' ? [node] : node.children.flatMap(leaves)
  store.setState((s: any) => ({ workspaces: s.workspaces.map((w: any) =>
    ({ ...w, focusedLeafId: leaves(w.layout).find(l => l.id !== w.focusedLeafId).id })) }))
})

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'platform', { value: 'Win32' }))
  await page.goto('/tests/fixtures/app.html?admin=1')
  await expect(page.locator('.xterm')).toHaveCount(2)
  await show(page, { request })
  await page.getByLabel('sudo password').click()
})

test('a pane that takes the focus never gets the rest of the password', async ({ page }) => {
  const field = page.getByLabel('sudo password')
  await page.keyboard.type('made ')
  await focusOtherPane(page)
  await page.keyboard.type('up one')
  await expect(field).toHaveValue('made up one')
  await page.keyboard.press('Enter')
  await expect.poll(() => typed(page)).toEqual({ writes: '', answers: ['made up one'] })
  // Without the card the pane does get the keyboard, so this test can fail.
  await show(page, { request: null })
  await expect(field).toHaveCount(0)
  await focusOtherPane(page)
  await page.keyboard.type('ls')
  await expect.poll(async () => (await typed(page)).writes).toBe('ls')
})

test('Deny is keyboard accessible while the connection opens', async ({ page }) => {
  await show(page, { request: { ...request, ticket: null } })
  await expect(page.getByLabel('sudo password')).not.toBeEditable()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'Deny' })).toBeFocused()
})

test('when the request ends while typing, the rest goes nowhere', async ({ page }) => {
  const field = page.getByLabel('sudo password')
  await page.keyboard.type('made ')
  // Being answered on the phone, then open.
  await show(page, { request: { ...request, ticket: null } })
  await page.keyboard.type('up')
  await show(page, { request: null, session: { id: 's', label: 'test-box', target: 't', pane: 'gone', idleMinutes: 5, openedMs: 1, jobs: 0, ending: false } })
  await expect(page.getByText('Request ended')).toBeVisible()
  await focusOtherPane(page)
  await page.keyboard.type(' one')
  await page.keyboard.press('Enter')
  await expect(field).toBeFocused()
  await expect(field).toHaveValue('')
  // Still there shortly after the last key, gone when the typing has stopped.
  await page.waitForTimeout(1000)
  await expect(field).toBeFocused()
  await expect(field).toHaveCount(0)
  expect(await typed(page)).toEqual({ writes: '', answers: [] })
})

test('what was typed for one request never answers the next', async ({ page }) => {
  const field = page.getByLabel('sudo password')
  await page.keyboard.type('made ')
  await show(page, { request: { ...request, id: 'request-2', ticket: 'ticket-2', label: 'other-box' } })
  await page.keyboard.type('up')
  await page.keyboard.press('Enter')
  await expect(page.getByText('An agent asks for root on other-box')).toBeVisible()
  await expect(field).toHaveValue('')
  await expect(field).toBeEditable()
  await expect(field).toBeFocused()
  await page.keyboard.type('second')
  await page.keyboard.press('Enter')
  await expect.poll(() => typed(page)).toEqual({ writes: '', answers: ['second'] })
})
