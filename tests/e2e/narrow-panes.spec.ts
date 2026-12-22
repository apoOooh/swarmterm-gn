import { test, expect, type Page } from '@playwright/test'

// src/lib/terminal-size.ts, which this runner cannot import.
const MIN_AGENT_COLS = 44
const MIN_AGENT_ROWS = 10

/** One Claude pane beside shells, split until it is a sliver. Returns its ids. */
async function sliver(page: Page, direction: 'horizontal' | 'vertical'): Promise<{ leaf: string; terminal: string }> {
  await page.goto('/tests/fixtures/app.html')
  await expect(page.locator('[data-leaf-id]')).toHaveCount(2)
  const ids = await page.evaluate(direction => {
    const store = (window as any).fixture.useAppStore
    const { workspaceId, paneId } = store.getState().createWorkspace({ cwd: '/project', terminalCount: 1, agentIds: ['claude-code'] })
    for (let i = 0; i < 4; i++) store.getState().splitPane(paneId, direction, undefined, workspaceId)
    const find = (n: any): any => n.type === 'leaf' ? (n.id === paneId ? n : undefined) : find(n.children[0]) ?? find(n.children[1])
    const { layout } = store.getState().workspaces.find((w: any) => w.id === workspaceId)
    return { leaf: paneId, terminal: find(layout).terminalId }
  }, direction)
  await expect.poll(() => size(page, ids.terminal)).toBeTruthy()
  return ids
}
const size = (page: Page, id: string): Promise<[number, number] | undefined> =>
  page.evaluate(id => (window as any).fixture.sizes.get(id), id)
const output = (page: Page, id: string, text: string, replay?: { cols: number; rows: number }): Promise<void> =>
  page.evaluate(([id, text, replay]) => (window as any).fixture.output(id, text, replay), [id, text, replay] as const)
const screen = (page: Page, leaf: string) => page.locator(`[data-leaf-id="${leaf}"] .xterm-screen`)

test('an agent pane too narrow for its CLI is clipped, stays put while typing and selects what is visible', async ({ page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  const { leaf, terminal } = await sliver(page, 'horizontal')
  const pane = (await page.locator(`[data-leaf-id="${leaf}"]`).boundingBox())!
  await expect.poll(async () => (await size(page, terminal))?.[0]).toBe(MIN_AGENT_COLS)
  expect((await size(page, terminal))![1]).toBeGreaterThan(MIN_AGENT_ROWS)
  const before = (await screen(page, leaf).boundingBox())!
  expect(before.width).toBeGreaterThan(pane.width)
  expect(before.x).toBeGreaterThanOrEqual(pane.x)

  await output(page, terminal, 'left words up to the hidden right side')
  await page.mouse.dblclick(before.x + 10, before.y + 8)
  await page.keyboard.press('Control+c')
  await expect.poll(() => page.evaluate(() => (window as any).fixture.textClipboard())).toBe('left')

  // The caret sits in the hidden part. Typing must not scroll to it.
  await page.keyboard.type('abc')
  await expect.poll(() => page.evaluate(() => (window as any).fixture.counters.writes.join(''))).toContain('abc')
  expect(await screen(page, leaf).boundingBox()).toEqual(before)
})

test('an agent pane too low for its CLI shows the bottom rows', async ({ page }) => {
  const { leaf, terminal } = await sliver(page, 'vertical')
  await expect.poll(async () => (await size(page, terminal))?.[1]).toBe(MIN_AGENT_ROWS)
  const pane = (await page.locator(`[data-leaf-id="${leaf}"]`).boundingBox())!
  const box = (await screen(page, leaf).boundingBox())!
  expect(box.y).toBeLessThan(pane.y)
  expect(box.y + box.height).toBeLessThanOrEqual(pane.y + pane.height)
  expect(pane.y + pane.height - box.y - box.height).toBeLessThan(12)
})

for (const place of ['visible', 'behind another workspace', 'in a hidden window'])
  test(`a pane that survived at 2 columns recovers on attach, ${place}`, async ({ page }) => {
    const { terminal } = await sliver(page, 'horizontal')
    if (place === 'behind another workspace')
      await page.evaluate(() => (window as any).fixture.useAppStore.getState().createWorkspace({ cwd: '/project', terminalCount: 1, agentIds: ['terminal'] }))
    if (place === 'in a hidden window')
      await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' }))
    await page.evaluate(id => (window as any).fixture.sizes.delete(id), terminal)
    await output(page, terminal, 'x\r\n'.repeat(5), { cols: 2, rows: 60 })
    // The replay first asks for one column less, so that the CLI repaints.
    await expect.poll(async () => (await size(page, terminal))?.[0]).toBe(MIN_AGENT_COLS)
    await page.waitForTimeout(300)
    expect((await size(page, terminal))![0]).toBe(MIN_AGENT_COLS)
  })
