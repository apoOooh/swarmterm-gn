import assert from 'node:assert/strict'
import { inventory } from './mobile-fixture.mjs'

function range(first, last, older = first > 1 ? 'before-' + first : undefined) {
  const messages = []
  for (let n = first; n <= last; n++) {
    messages.push({ role: 'assistant', key: String(n), text: 'Row ' + n })
  }
  return { messages, older, found: true, truncated: false }
}

const pushPage = (f, page) => f.push({ id: 'content', target: 'w/p', generation: 'g1', page })
const earlier = (page) => page.getByRole('button', { name: 'Earlier messages' })
const cursors = (f) => f.requests.filter((q) => q.op === 'thread.get').map((q) => q.before)
const row = (page, n) => page.getByText('Row ' + n, { exact: true })
const position = (page, n) => row(page, n).evaluate((el) =>
  el.getBoundingClientRect().top - el.closest('.thread').getBoundingClientRect().top)
const toTop = (page) => page.locator('.thread').evaluate((el) => { el.scrollTop = 0 })

async function open(f, tail) {
  f.content = (_, data) => ({ ...data, page: tail })
  await f.page.getByText('Remote access', { exact: true }).click()
  await row(f.page, tail.messages.at(-1).key).waitFor()
}

async function rows(page, first, last) {
  assert.deepEqual(await page.locator('.thread .assistant p').allTextContents(),
    range(first, last).messages.map((m) => m.text))
}

export function registerHistory(mobile) {
  mobile('history scroll keeps the reading position during a rolling update and a delayed prepend', async (f) => {
    const { page } = f
    let read
    f.respond = (q) => {
      if (q.op !== 'thread.get') return {}
      read = q
    }
    Object.assign(f.snapshot.workspaces[0].panes[1], { status: 'working', action: 'steer' })
    await open(f, range(12, 31))
    await page.getByLabel('Message codex').fill('Keep working')
    await toTop(page)
    await page.locator('.earlier:disabled').waitFor({ timeout: 3000 })
    const y = await position(page, 13)
    await pushPage(f, range(15, 34))
    await row(page, 34).waitFor()
    assert.ok(Math.abs(await position(page, 13) - y) < 2)
    await page.getByRole('button', { name: 'Send', exact: true }).tap()
    await page.waitForFunction(() => document.querySelector('textarea').value === '')
    assert.equal(f.requests.find((q) => q.op === 'prompt.send').action, 'steer')
    // The user can keep reading while the request is in flight.
    await page.locator('.thread').evaluate((el) => { el.scrollTop = 90 })
    const moved = await position(page, 13)
    assert.deepEqual(cursors(f), ['before-12'])
    await f.push({ id: read.id, page: range(4, 12) })
    await row(page, 4).waitFor()
    assert.ok(Math.abs(await position(page, 13) - moved) < 2)
    await rows(page, 4, 34)
    f.respond = () => ({ page: range(1, 3) })
    await toTop(page)
    await row(page, 1).waitFor()
    assert.deepEqual(cursors(f), ['before-12', 'before-4'])
    assert.equal(await earlier(page).count(), 0)
    await rows(page, 1, 34)
    await page.getByRole('button', { name: /Latest/ }).tap()
    await page.waitForFunction(() => {
      const el = document.querySelector('.thread')
      return el.scrollHeight - el.scrollTop - el.clientHeight < 2
    })
  })

  mobile('history scroll keeps a good chat through transient missing and empty updates', async (f) => {
    const { page } = f
    await page.clock.install()
    await open(f, range(1, 20))
    for (const found of [false, true]) {
      await pushPage(f, { found, messages: [], truncated: false })
      f.snapshot.workspaces[0].panes[1].name = 'Tick ' + found
      await f.push(f.snapshot)
      await page.getByText('Tick ' + found, { exact: true }).waitFor()
      assert.equal(await page.getByText(/History unavailable|No messages yet/).count(), 0)
      await rows(page, 1, 20)
    }
    await f.push({ id: 'content', target: 'w/p', generation: 'g1', error: 'Transcript unavailable.' })
    f.snapshot.workspaces[0].panes[1].name = 'Read error'
    await f.push(f.snapshot)
    await page.getByText('Read error', { exact: true }).waitFor()
    assert.equal(await page.getByText(/Waiting for the PC|Transcript unavailable/).count(), 0)
    await page.clock.fastForward(7000)
    const warning = page.getByText(/Showing the last conversation/)
    await warning.waitFor()
    await rows(page, 1, 20)
    await pushPage(f, range(2, 21))
    await row(page, 21).waitFor()
    await warning.waitFor({ state: 'hidden' })
    await rows(page, 1, 21)
    f.content = (_, data) => ({ ...data, page: { found: false, messages: [], truncated: false } })
    f.snapshot.workspaces[0].panes[1].generation = 'g3'
    await f.push(f.snapshot)
    await page.getByText(/History unavailable/).waitFor()
    assert.equal(await row(page, 21).count(), 0)
  })

  mobile('history scroll fills the gap between disjoint live windows without dropping loaded rows', async (f) => {
    const { page } = f
    await open(f, range(1, 20))
    await toTop(page)
    await page.locator('.latest').waitFor()
    f.respond = (q) => ({ page: q.before === 'before-52' ? range(32, 51) : range(12, 31) })
    await pushPage(f, range(52, 71))
    await row(page, 21).waitFor()
    await rows(page, 1, 71)
    assert.deepEqual(cursors(f), ['before-52', 'before-32'])
    assert.equal(await page.locator('.thread').evaluate((el) => el.scrollTop), 0)
  })

  mobile('history scroll on a short saved chat waits for intent and follows empty pages', async (f) => {
    const { page } = f
    f.respond = (q) => {
      if (q.before === 'before-9') return { page: range(9, 8, 'empty') }
      if (q.before === 'empty') return { page: range(9, 9, 'same-row') }
      if (q.before === 'same-row') return { page: range(4, 8) }
      return { page: range(1, 3) }
    }
    await open(f, range(9, 9))
    const thread = page.locator('.thread')
    assert.ok(await thread.evaluate((el) => el.scrollHeight === el.clientHeight))
    assert.deepEqual(cursors(f), [])
    await thread.dispatchEvent('wheel', { deltaY: -120 })
    await row(page, 4).waitFor()
    assert.deepEqual(cursors(f), ['before-9', 'empty', 'same-row'])
    await earlier(page).tap()
    await row(page, 1).waitFor()
    await rows(page, 1, 9)
    assert.deepEqual(cursors(f), ['before-9', 'empty', 'same-row', 'before-4'])
    assert.equal(await page.locator('textarea').count(), 0)
  }, { snapshot: inventory('g2', true) })

  mobile('history scroll accepts a downward drag on an empty page and does not undo Latest', async (f) => {
    const { page } = f
    f.content = (_, data) => ({ ...data, page: range(21, 20) })
    f.respond = () => ({ page: range(4, 20) })
    await page.getByText('Remote access', { exact: true }).click()
    await earlier(page).waitFor()
    assert.deepEqual(cursors(f), [])
    await page.locator('.thread').evaluate((el) => {
      for (const [type, clientY] of [['touchstart', 100], ['touchmove', 140], ['touchmove', 185]]) {
        const event = new Event(type, { bubbles: true })
        Object.defineProperty(event, 'touches', { value: [{ clientY }] })
        el.dispatchEvent(event)
      }
    })
    await row(page, 4).waitFor()
    assert.deepEqual(cursors(f), ['before-21'])
    let read
    f.respond = (q) => { read = q }
    await earlier(page).tap()
    await page.locator('.earlier:disabled').waitFor()
    await page.locator('.latest').tap()
    await page.locator('.latest').waitFor({ state: 'hidden' })
    assert.deepEqual(cursors(f), ['before-21', 'before-4'])
    await f.push({ id: read.id, page: range(1, 3) })
    await row(page, 1).waitFor()
    await rows(page, 1, 20)
    assert.ok(await page.locator('.thread').evaluate((el) =>
      el.scrollHeight - el.scrollTop - el.clientHeight < 2))
  })

  mobile('history scroll in a recent Claude preview preserves its anchor after expiry and recovers on refusal', async (f) => {
    const { page } = f
    const item = { id: 'preview', name: 'Archived chat', agent: 'claude-code', updatedAtMs: 42 }
    f.respond = (q) => {
      if (q.op === 'session.list') return { recent: [item] }
      if (!q.before) return { page: range(17, 36) }
      if (q.before === 'before-17') return { page: range(4, 16) }
      return { error: 'Unavailable or stale target' }
    }
    await page.getByRole('button', { name: /^Recent sessions for/ }).click()
    await page.getByText('Archived chat', { exact: true }).click()
    await row(page, 36).waitFor()
    await page.clock.setFixedTime(new Date(Date.now() + 180000))
    await toTop(page)
    await row(page, 4).waitFor()
    assert.deepEqual(cursors(f), [undefined, 'before-17'])
    const y = await position(page, 17)
    assert.ok(y > 0 && y < 120, 'previous first row stays in view')
    await toTop(page)
    await page.getByText(/Refresh recent sessions/).waitFor()
    await rows(page, 4, 36)
    assert.deepEqual(cursors(f), [undefined, 'before-17', 'before-4'])
    assert.ok(f.requests.filter((q) => q.op === 'thread.get').every((q) =>
      q.workspaceId === 'w' && q.recentId === 'preview' && !q.paneId))
    page.once('dialog', (d) => d.accept())
    await page.getByRole('button', { name: 'Resume on PC' }).tap()
    await page.getByText(/Refresh recent sessions/).first().waitFor()
    assert.ok(!f.requests.some((q) => q.op === 'session.resume'))
  })

  mobile('history scroll requires a fresh recent list before opening another preview', async (f) => {
    const { page } = f
    f.respond = () => ({ recent: [{ id: 'old', name: 'Older preview', agent: 'codex', updatedAtMs: 42 }] })
    await page.getByRole('button', { name: /^Recent sessions for/ }).click()
    const preview = page.getByText('Older preview', { exact: true })
    await preview.waitFor()
    await page.clock.setFixedTime(new Date(Date.now() + 180000))
    await preview.click()
    await page.getByText(/Refresh recent sessions/).waitFor()
    assert.deepEqual(cursors(f), [])
  })
}
