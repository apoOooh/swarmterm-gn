import assert from 'node:assert/strict'
import { history, inventory } from './mobile-fixture.mjs'

const height = async (field) => (await field.boundingBox()).height
const long = 'Review the changes and explain each step. '.repeat(100)

async function open(page) {
  await page.getByText('Remote access', { exact: true }).click()
  await page.getByText('All tests passed.').waitFor()
  return page.getByLabel('Message codex')
}

export function registerComposer(mobile) {
  mobile('composer grows on focus and wrapping, scrolls and compacts after confirmation', async (f) => {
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
    assert.ok(await height(field) > focused)
    await f.push({ id: request.id })
    await page.waitForFunction(() => document.querySelector('.composer textarea').value === '')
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
    assert.equal(await field.inputValue(), draft)
    await page.getByRole('button', { name: 'Retry', exact: true }).waitFor()
    await fits(304)
    assert.equal(f.requests.find((q) => q.op === 'prompt.send').action, 'steer')
  })
}
