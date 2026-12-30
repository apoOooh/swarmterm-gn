import assert from 'node:assert/strict'
import { history, inventory } from './mobile-fixture.mjs'

const height = async (field) => (await field.boundingBox()).height
const long = 'Review the changes and explain each step. '.repeat(100)

async function open(page) {
  await page.getByText('Remote access', { exact: true }).click()
  await page.getByText('All tests passed.').waitFor()
  return page.getByLabel('Message codex')
}

// Exercise both browser paste and keyboards that first look up an editable
// text field. A synthetic paste has no default, so insert through the browser
// keyboard only if the page allows it. Never touch the machine clipboard.
async function pasteText(page, text, firstField = false) {
  const allowed = await page.evaluate(({ text, firstField }) => {
    if (firstField) {
      const fields = document.querySelectorAll('input[type=search],input[type=text],textarea')
      Array.from(fields).find(el => !el.readOnly && !el.disabled && el.getClientRects().length)?.focus()
    }
    const data = new DataTransfer()
    data.setData('text/plain', text)
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: data })
    return document.activeElement.dispatchEvent(event)
  }, { text, firstField })
  assert.ok(allowed)
  await page.keyboard.insertText(text)
}

export function registerComposer(mobile) {
  mobile('composer paste on a tablet reaches chat and Steer Codex instead of a workspace filter', async f => {
    const { page } = f
    await page.setViewportSize({ width: 1100, height: 740 })
    await page.getByRole('searchbox').fill('Remote')
    const field = await open(page)
    await field.tap()
    await pasteText(page, 'Check this', true)
    assert.equal(await field.inputValue(), 'Check this')
    const search = page.getByRole('button', { name: 'Search open workspaces, panes or agents' })
    assert.equal(await search.innerText(), 'Remote')
    await search.tap()
    const filter = page.getByRole('searchbox')
    assert.ok(await filter.evaluate(el => document.activeElement === el))
    await filter.selectText()
    await pasteText(page, 'codex')
    assert.equal(await filter.inputValue(), 'codex')
    await field.tap()
    await field.evaluate(el => el.setSelectionRange(6, 10))
    Object.assign(f.snapshot.workspaces[0].panes[1], { status: 'working', action: 'steer' })
    await f.push(f.snapshot)
    await page.getByPlaceholder('Steer Codex').waitFor()
    assert.ok(await field.evaluate(el => document.activeElement === el))
    await pasteText(page, 'both\nlines', true)
    assert.equal(await field.inputValue(), 'Check both\nlines')
    assert.equal(await search.innerText(), 'codex')
    await page.getByRole('button', { name: 'Clear search' }).tap()
    assert.equal(await filter.inputValue(), '')
    assert.ok(await filter.evaluate(el => document.activeElement === el))
    await field.tap()
    assert.equal(await filter.count(), 0)
    assert.ok(f.requests.every(q => q.op === 'watch'))
  })

  mobile('composer paste after phone drawer search and rotation stays in the focused draft', async f => {
    const { page } = f
    const field = await open(page)
    await field.fill('Keep ')
    await page.getByRole('button', { name: 'Switch panes' }).tap()
    const drawer = page.getByRole('dialog', { name: 'Switch panes' })
    await drawer.getByRole('searchbox').fill('Other')
    await drawer.getByRole('button', { name: 'Close pane switcher' }).tap()
    await drawer.waitFor({ state: 'detached' })
    await field.tap()
    await field.evaluate(el => el.setSelectionRange(5, 5))
    await pasteText(page, 'writing')
    await page.setViewportSize({ width: 1024, height: 600 })
    await page.locator('.workspace-rail').waitFor()
    assert.ok(await field.evaluate(el => document.activeElement === el))
    await pasteText(page, ' here', true)
    await page.setViewportSize({ width: 390, height: 640 })
    await page.locator('.workspace-rail').waitFor({ state: 'detached' })
    await pasteText(page, '.')
    assert.equal(await field.inputValue(), 'Keep writing here.')
    assert.ok(f.requests.every(q => q.op === 'watch'))
  })

  mobile('composer grows on focus and wrapping, scrolls and compacts on send', async (f) => {
    const { page } = f
    const field = await open(page)
    const compact = await height(field)
    await field.tap()
    const focused = await height(field)
    assert.ok(focused >= compact + 44)
    await page.keyboard.insertText(long)
    assert.ok(await height(field) > focused + 100)
    assert.ok(await field.evaluate((el) => {
      el.scrollTop = 100
      return el.scrollTop === 100 && el.scrollHeight > el.clientHeight
    }))
    await field.evaluate((el) => el.setSelectionRange(115, 115))
    await page.keyboard.insertText('EDIT')
    assert.ok(await field.evaluate((el) => el.selectionStart === 119 && el.scrollTop < el.scrollHeight / 2))
    const pending = Promise.withResolvers()
    f.respond = (q) => pending.resolve(q)
    // Keep focus through activation, as with a keyboard-assisted send.
    await page.getByRole('button', { name: 'Send', exact: true }).evaluate((el) => el.click())
    const request = await pending.promise
    assert.equal(request.text, long.slice(0, 115) + 'EDIT' + long.slice(115))
    assert.equal(await field.inputValue(), '')
    assert.equal(await height(field), compact)
    await f.push({ id: request.id })
    await page.waitForFunction(() => !document.querySelector('.composer textarea').readOnly)
    assert.equal(await height(field), compact)
    assert.ok(await field.evaluate((el) => el === document.activeElement))
    await page.keyboard.type('Next')
    assert.equal(await height(field), focused)
    await page.locator('.thread').tap()
    assert.equal(await height(field), compact)
    assert.equal(await field.inputValue(), 'Next')
  })

  mobile('composer uses full phone width for steering, collapses and resumes above the keyboard', async (f) => {
    const { page } = f
    const field = await open(page)
    f.snapshot = inventory()
    Object.assign(f.snapshot.workspaces[0].panes[1], { status: 'working', action: 'steer' })
    await f.push(f.snapshot)
    const stop = page.getByRole('button', { name: 'Interrupt agent' })
    const send = page.getByRole('button', { name: 'Send', exact: true })
    const collapse = page.getByRole('button', { name: 'Collapse editor' })
    await stop.waitFor()
    await page.evaluate(() => {
      Object.defineProperty(visualViewport, 'height', { configurable: true, value: 446 })
      visualViewport.dispatchEvent(new Event('resize'))
    })
    const compact = await height(field)
    await field.tap()
    const focused = await height(field)
    assert.ok(focused >= 120)
    const draft = 'x'.repeat(15000)
    await page.keyboard.insertText(draft)
    const box = await field.boundingBox()
    assert.ok(box.width > 390 * 0.85 && box.height > focused)
    assert.ok(await field.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight > el.clientHeight))
    const [left, middle, right] = await Promise.all([stop, collapse, send].map((control) => control.boundingBox()))
    assert.ok(left.x + left.width < middle.x && middle.x + middle.width < right.x)
    for (const rect of [left, middle, right]) {
      assert.ok(rect.width >= 44 && rect.height >= 44 && rect.y >= box.y + box.height && rect.y + rect.height <= 446)
    }
    await collapse.tap()
    assert.equal(await height(field), compact)
    assert.ok(await field.evaluate((el) => el !== document.activeElement))
    await field.tap()
    assert.ok(await field.evaluate((el) => el === document.activeElement))
    assert.equal(await field.inputValue(), draft)
    assert.equal(await height(field), box.height)
    assert.equal(f.requests.filter((q) => ['agent.interrupt', 'prompt.send'].includes(q.op)).length, 0)
  })

  mobile('composer fits above a mobile keyboard and keeps failed steering text', async (f) => {
    const { page } = f
    const field = await open(page)
    await field.fill('First')
    await page.keyboard.press('Enter')
    await page.keyboard.insertText('Second')
    assert.equal(await field.inputValue(), 'First\nSecond')
    const draft = 'A line of dictated text.\n'.repeat(60)
    await field.fill(draft)
    f.snapshot = inventory()
    Object.assign(f.snapshot.workspaces[0].panes[1], { status: 'working', action: 'steer' })
    await f.push(f.snapshot)
    await page.getByLabel('Interrupt agent').waitFor()
    await page.evaluate(() => {
      Object.defineProperty(visualViewport, 'height', { configurable: true, value: 340 })
      visualViewport.dispatchEvent(new Event('resize'))
    })
    async function fits(limit) {
      assert.ok(await height(field) >= 120)
      for (const control of [field, page.getByLabel('Interrupt agent'), page.getByRole('button', { name: /^(Send|Retry)$/ })]) {
        const box = await control.boundingBox()
        assert.ok(box.y >= 0 && box.y + box.height <= limit && box.height >= 44 && box.width >= 44)
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
        document.documentElement.scrollHeight <= innerHeight))
    }
    await fits(340)
    await page.evaluate(() => { delete visualViewport.height })
    await page.setViewportSize({ width: 320, height: 304 })
    await page.waitForFunction(() => document.querySelector('.composer').getBoundingClientRect().bottom <= 304)
    await fits(304)
    await f.push({
      id: 'content', target: 'w/p', generation: 'g1',
      ...history('Long transcript. '.repeat(100), '2'),
    })
    await page.getByText(/Long transcript/).waitFor()
    await page.locator('.thread').evaluate((el) => { el.scrollTop = 100 })
    const latest = page.getByRole('button', { name: /Latest/ })
    await latest.waitFor()
    f.respond = () => ({ error: 'Action unavailable. Check your PC.' })
    await page.getByRole('button', { name: 'Send', exact: true }).tap()
    await page.getByText('Action unavailable. Check your PC.').waitFor()
    await page.getByText(/Send unconfirmed/).waitFor()
    assert.ok(await latest.isVisible())
    assert.ok(await latest.evaluate(button => {
      const box = button.getBoundingClientRect()
      return [...document.querySelectorAll('.session-notices')].every(notice => {
        const area = notice.getBoundingClientRect()
        return area.bottom <= box.top || area.top >= box.bottom
      })
    }))
    assert.equal(await field.inputValue(), draft)
    await page.getByRole('button', { name: 'Retry', exact: true }).waitFor()
    await fits(304)
    assert.equal(f.requests.find((q) => q.op === 'prompt.send').action, 'steer')
  })
}
