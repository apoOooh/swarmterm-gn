import { test, expect, type Page } from '@playwright/test'

// src/lib/terminal-size.ts, which this runner cannot import.
const MIN_AGENT_COLS = 44
const MIN_AGENT_ROWS = 24

/** One agent pane beside shells, split until it is a sliver. Returns its ids. */
async function sliver(page: Page, direction: 'horizontal' | 'vertical', agent = 'claude-code'): Promise<{ leaf: string; terminal: string }> {
  await page.goto('/tests/fixtures/app.html')
  await expect(page.locator('[data-leaf-id]')).toHaveCount(2)
  const ids = await page.evaluate(({ direction, agent }) => {
    const store = (window as any).fixture.useAppStore
    const { workspaceId, paneId } = store.getState().createWorkspace({ cwd: '/project', terminalCount: 1, agentIds: [agent] })
    for (let i = 0; i < 4; i++) store.getState().splitPane(paneId, direction, undefined, workspaceId)
    const find = (n: any): any => n.type === 'leaf' ? (n.id === paneId ? n : undefined) : find(n.children[0]) ?? find(n.children[1])
    const { layout } = store.getState().workspaces.find((w: any) => w.id === workspaceId)
    return { leaf: paneId, terminal: find(layout).terminalId }
  }, { direction, agent })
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

for (const replay of [false, true]) test('Remote submits a scrolling Claude draft exactly once ' +
  (replay ? 'after reattach' : 'in a new pane'), async ({ page }) => {
  const { terminal } = await sliver(page, 'horizontal')
  if (replay) await output(page, terminal, 'old history', { cols: 2, rows: 10 })
  await expect.poll(async () => (await size(page, terminal))?.[0]).toBe(MIN_AGENT_COLS)
  const writes = await page.evaluate(async id => {
    const f = (window as any).fixture
    const load = (path: string) => import(/* @vite-ignore */ path)
    const registry = await load('/src/lib/terminal-registry.ts')
    const { deliverInput } = await load('/src/remote/delivery.ts')
    const rule = '─'.repeat(44)
    const paint = (rows: string[]) => f.output(id, '\x1b[?2004h\x1b[2J\x1b[H' +
      [...rows, rule, '  5h 22% left', '  7d 3% left', '  Opus 5.6 medium', '  agents 0', '  ⠀', '  ⏵⏵ auto mode on'].join('\r\n'))
    const empty = () => paint([rule, '❯ '])
    empty()
    await registry.terminalDrawn(id)
    const text = 'Checking the message field with some words. '.repeat(20).slice(0, 679)
    f.onCheckedWrite = (_: string, data: string) => data === '\r' ? empty() : paint([
      '─── ↑ 15 more ' + '─'.repeat(30), '  words. Checking the message field with',
      '  some words. Checking the message field', '  with some words. Checking the messag',
    ])
    await deliverInput({ id: 'test', agent: 'claude-code', op: 'prompt.send', text }, {
      tid: id, spawn: registry.getTerminalSpawnId(id), sawChat: () => true, current: () => ({}),
    })
    return f.counters.writes
  }, terminal)
  expect(writes).toEqual(['\x1b[200~' + 'Checking the message field with some words. '.repeat(20).slice(0, 679) + '\x1b[201~', '\r'])
})

test('Remote opens the Codex model picker exactly once with a wrapped status at 44 columns', async ({ page }) => {
  const { terminal } = await sliver(page, 'horizontal', 'codex')
  await expect.poll(async () => (await size(page, terminal))?.[0]).toBe(MIN_AGENT_COLS)
  const result = await page.evaluate(async id => {
    const f = (window as any).fixture
    const load = (path: string) => import(/* @vite-ignore */ path)
    const registry = await load('/src/lib/terminal-registry.ts')
    const { deliverInput } = await load('/src/remote/delivery.ts')
    const { useAgentStateStore } = await load('/src/store/agent-state-store.ts')
    const rule = '─'.repeat(44)
    const paint = (rows: string[]) => f.output(id, '\x1b[?2004h\x1b[2J\x1b[H' + rows.join('\r\n'))
    const prompt = (draft: string) => paint([rule, '› ' + draft, rule,
      '  GPT-6.3-Astra low · weekly 22% left ·', '  584M in · 653K out · ~$1,234.56', '  [default]',
      '  ← 3 agents · ? for shortcuts', '  ⚠ 2 warnings · f2 to view\x1b[2;3H'])
    prompt('\x1b[2mAsk Codex to do anything\x1b[0m')
    await registry.terminalDrawn(id)
    useAgentStateStore.setState({ byId: { [id]: { state: 'idle', sinceMs: Date.now() } } })
    f.onCheckedWrite = (_: string, data: string) => data === '\r'
      ? paint(['Select Model and Effort', '› 1. GPT-6.3-Astra', '  2. GPT-6.2-Sol', 'enter select · esc back'])
      : prompt('/model ')
    await deliverInput({ id: 'test', agent: 'codex', op: 'slash.send', text: '/model', slash: 'ready' }, {
      tid: id, spawn: registry.getTerminalSpawnId(id), sawChat: () => true, current: () => ({ slash: 'ready' }),
    })
    return { writes: f.counters.writes, menu: !!registry.getRemoteScreen(id)?.menu }
  }, terminal)
  expect(result).toEqual({ writes: ['\x1b[200~/model \x1b[201~', '\r'], menu: true })
})
