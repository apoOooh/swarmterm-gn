import assert from 'node:assert/strict'
import { inventory } from './mobile-fixture.mjs'

const button = (page, name) => page.getByRole('button', { name, exact: true })
const slider = (page, name) => page.getByRole('slider', { name, exact: true })
const font = locator => locator.evaluate(el => parseFloat(getComputedStyle(el).fontSize))
const frames = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
const useChat = page => page.getByText('Remote access', { exact: true }).tap()
const general = page => page.getByRole('tabpanel', { name: 'General' })
const shot = async (page, key) => {
  if (process.env.REMOTE_TEXT_SHOTS) await page.screenshot({path: process.env.REMOTE_TEXT_SHOTS + '/' + key + '.png'})
}
async function openSettings(page) {
  await button(page, 'Switch panes').tap()
  await button(page.locator('.drawer-heading'), 'Settings').tap()
  await general(page).waitFor()
}
async function closeSettings(page) {
  await button(page, 'Close settings').tap()
  await button(page, 'Close pane switcher').tap()
}

export function registerDisplay(mobile) {
  mobile('text settings migrate once, persist an absolute override and reset sizes independently', async ({ page }) => {
    await page.evaluate(() => localStorage.setItem('swarmterm.display.v1', JSON.stringify({
      size: 'Larger', motion: true, timestamps: true, compact: true, nowrap: true,
    })))
    await page.reload()
    await button(page, 'Settings').tap()
    const app = slider(page, 'App text')
    const chat = slider(page, 'Chat text')
    const workspaces = slider(page, 'Workspaces & sidebar text')
    assert.equal(await app.inputValue(), '16')
    assert.equal(await chat.inputValue(), '21')
    await button(page, 'Increase App text').tap()
    assert.equal(await app.inputValue(), '17')
    await page.getByLabel('Follow app for Workspaces & sidebar').uncheck()
    assert.equal(await workspaces.inputValue(), '17')
    await workspaces.press('Home')
    await app.press('End')
    assert.equal(await app.inputValue(), '24')
    assert.ok(await button(page, 'Increase App text').isDisabled())
    assert.equal(await font(page.locator('.rs-sample > div').last()), 21)
    assert.equal(await font(page.locator('.rs-sample > div').first()), 14 * 15 / 16)
    await page.reload()
    await button(page, 'Settings').tap()
    assert.equal(await workspaces.inputValue(), '14')
    assert.equal(await app.inputValue(), '24')
    assert.equal(await chat.inputValue(), '21')
    await page.getByLabel('Follow app for Chat').check()
    assert.equal(await chat.count(), 0)
    assert.equal(await font(page.locator('.rs-sample > div').last()), 24)
    await button(page, 'Reset text sizes').tap()
    assert.equal(await app.inputValue(), '16')
    assert.equal(await workspaces.count(), 0)
    assert.ok(await page.getByLabel('Show message timestamps').isChecked())
    assert.ok(await page.getByLabel('Compact chat spacing').isChecked())
    assert.ok(await page.getByLabel('Reduce motion').isChecked())
    assert.ok(await page.getByLabel('Scroll long live lines horizontally').isChecked())
    await page.evaluate(() => {
      const save = Storage.prototype.setItem
      Storage.prototype.setItem = function(key, value) {
        if (key === 'swarmterm.display.v2') throw Error('Read-only')
        return save.call(this, key, value)
      }
    })
    await button(page, 'Decrease App text').tap()
    await page.getByText(/Storage unavailable/).waitFor()
    await button(page, 'Close settings').tap()
    await button(page, 'Settings').tap()
    assert.equal(await app.inputValue(), '15')
    await page.reload()
    await button(page, 'Settings').tap()
    assert.equal(await app.inputValue(), '16')
    assert.equal(await chat.count(), 0)
  })

  mobile('text settings support keyboard tabs and fit large text at phone and landscape widths', async ({ page }) => {
    await button(page, 'Settings').tap()
    const tab = name => page.getByRole('tab', { name })
    const focused = async item => assert.ok(await item.evaluate(el =>
      el === document.activeElement && el.getAttribute('aria-selected') === 'true'))
    await general(page).evaluate(el => { el.scrollTop = 150 })
    await tab('General').press('ArrowRight')
    await focused(tab('Notifications'))
    assert.equal(await slider(page, 'App text').count(), 0)
    await page.keyboard.press('ArrowRight')
    await focused(tab('General'))
    assert.ok(await general(page).evaluate(el => el.scrollTop > 100))
    await page.keyboard.press('End')
    await focused(tab('Notifications'))
    await page.keyboard.press('Home')
    await focused(tab('General'))
    await general(page).evaluate(el => { el.scrollTop = 0 })
    await shot(page, 'general-default')
    await slider(page, 'App text').fill('24')
    for (const [width, height] of [[320, 640], [360, 760], [844, 320], [959, 620], [960, 620], [1250, 900]]) {
      await page.setViewportSize({ width, height })
      await frames(page)
      assert.deepEqual(await page.locator('.rs-dialog').evaluate(dialog =>
        [...dialog.querySelectorAll('.rs-head, .rs-tabs, .rs-content:not([hidden]), .rs-type, .rs-range')]
          .filter(el => el.scrollWidth > el.clientWidth + 1 || el.clientHeight < 44).map(el => el.className)), [])
      assert.ok(await tab('Notifications').evaluate(el => el.getBoundingClientRect().bottom < innerHeight))
      await shot(page, 'general-max-' + width)
    }
    // Double the browser's base text size as well as trying the in-app scale.
    await page.setViewportSize({ width: 320, height: 640 })
    await slider(page, 'App text').fill('16')
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
    await frames(page)
    assert.equal(await font(page.locator('.rs-sample > div').last()), 32)
    assert.ok(await general(page).evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    assert.ok(await tab('Notifications').evaluate(el => el.clientHeight < 60))
    await shot(page, 'general-browser-200')
    await page.keyboard.press('Escape')
    assert.ok(await button(page, 'Settings').evaluate(el => el === document.activeElement))
  })

  mobile('text settings preserve visible chat and workspace rows and synchronize the editor', async f => {
    const { page } = f
    const messages = Array.from({ length: 40 }, (_, i) => ({
      role: 'assistant', key: String(i), text: 'Row ' + i + '. A long sentence for reflow. '.repeat(5),
    }))
    f.content = (_, data) => ({ ...data, page: { found: true, messages } })
    await useChat(page)
    const draft = page.locator('.composer textarea')
    await draft.fill('An unsent draft')
    const align = async (row, selector) => row.evaluate((el, selector) => {
      const box = el.closest(selector)
      box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top + 8
    }, selector)
    const offset = (row, selector) => row.evaluate((el, selector) =>
      el.getBoundingClientRect().top - el.closest(selector).getBoundingClientRect().top, selector)
    const msg = page.locator('.thread .assistant').nth(15)
    await align(msg, '.thread')
    await page.locator('.latest').waitFor()
    await button(page, 'Switch panes').tap()
    const pane = page.locator('.pane-drawer .row').nth(14)
    await align(pane, '.workspace-directory')
    await button(page.locator('.drawer-heading'), 'Settings').tap()
    await slider(page, 'App text').fill('24')
    await frames(page)
    assert.ok(Math.abs((await offset(msg, '.thread')) + 8) < 3)
    assert.ok(Math.abs((await offset(pane, '.workspace-directory')) + 8) < 3)
    assert.equal(await font(pane.locator('.pane-label')), 22.5)
    await page.getByLabel('Follow app for Chat').uncheck()
    await slider(page, 'Chat text').fill('14')
    await closeSettings(page)
    assert.equal(await font(msg), 14)
    assert.equal(await draft.inputValue(), 'An unsent draft')
    await draft.focus()
    assert.equal(await font(draft), 16)
    assert.equal(await font(page.locator('.message-size')), 16)
    assert.ok(Math.abs((await offset(msg, '.thread')) + 8) < 3)
    await page.locator('.latest').tap()
    await openSettings(page)
    await slider(page, 'Chat text').fill('23')
    await closeSettings(page)
    await frames(page)
    assert.ok(await page.locator('.thread').evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight < 2))
    await draft.focus()
    assert.equal(await font(draft), 23)
    assert.equal(await font(page.locator('.message-size')), 23)
    for (const width of [320, 959, 960, 1250]) {
      await page.setViewportSize({ width, height: 640 })
      await frames(page)
      if (width >= 960) assert.equal(await font(page.locator('.workspace-rail .pane-label').first()), 22.5)
      assert.ok(await page.locator('.thread').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
      await shot(page, 'chat-large-' + width)
    }
  }, { snapshot: (() => {
    const snapshot = inventory()
    const panes = snapshot.workspaces[0].panes
    for (let i = 0; i < 30; i++) panes.push({ ...panes[0], id: 'other' + i, name: 'Session ' + i })
    return snapshot
  })() })

  mobile('text settings keep search, answers and code readable above the keyboard', async f => {
    const { page } = f
    await button(page, 'Settings').tap()
    await page.getByLabel('Follow app for Chat').uncheck()
    await slider(page, 'Chat text').fill('24')
    await button(page, 'Close settings').tap()
    f.content = (_, data) => {
      data.page.messages[1].text = 'Review the code.\n\n```ts\n' + 'LongIdentifier'.repeat(12) + '\n```'
      delete data.page.older
      return data
    }
    await useChat(page)
    const code = page.locator('.answer pre')
    assert.equal(await font(code), 21)
    assert.ok(await code.evaluate(el => el.scrollWidth > el.clientWidth))
    await button(page, 'More session actions').tap()
    await button(page, 'Search in chat').tap()
    const search = page.getByLabel('Search messages')
    await search.fill('Review')
    assert.equal(await font(search), 24)
    await page.setViewportSize({ width: 960, height: 720 })
    await page.locator('.workspace-rail .rs-open').tap()
    await slider(page, 'Chat text').fill('20')
    await button(page, 'Close settings').tap()
    assert.equal(await search.inputValue(), 'Review')
    assert.equal(await font(search), 20)
    await page.locator('.workspace-rail .rs-open').tap()
    await slider(page, 'Chat text').fill('24')
    await button(page, 'Close settings').tap()
    await button(page, 'Cancel').tap()
    Object.assign(f.snapshot.workspaces[0].panes[1], {
      status: 'blocked', action: 'pick', input: 'wait', files: true,
      questionForm: { token: 'route', mode: 'single', question: 'Choose a route',
        options: [{ id: 'one', label: 'Express' }, { id: 'two', label: 'Scenic' }] },
    })
    await f.push(f.snapshot)
    await page.getByText('Choose a route').waitFor()
    assert.equal(await font(page.locator('.question-form legend')), 24)
    const composer = page.locator('.composer')
    await composer.locator('textarea').focus()
    await button(page, 'Wait for chat').waitFor()
    for (const [width, height] of [[320, 670], [320, 380], [844, 320]]) {
      await page.setViewportSize({ width, height })
      await frames(page)
      assert.ok(await composer.evaluate(el =>
        el.scrollWidth <= el.clientWidth + 1 && el.querySelector('textarea').clientWidth >= 64 &&
        el.querySelector('.primary').getBoundingClientRect().top >= el.getBoundingClientRect().top - 1))
      assert.ok(await page.locator('.question-footer').evaluate(el =>
        el.scrollWidth <= el.clientWidth && [...el.children].every(button => {
          const r = button.getBoundingClientRect()
          return r.width >= 44 && r.height >= 44 && r.top >= 0 && r.bottom <= innerHeight + 1
        })))
      await shot(page, 'question-max-' + width + '-' + height)
    }
    assert.ok(!f.requests.some(q => q.op === 'question.submit'))
  })

  mobile('text settings preserve the paused live line when the output reflows', async f => {
    const { page } = f
    f.content = (q, data) => q.text !== 'live' ? data : {
      ...data, output: Array.from({ length: 150 }, (_, i) => 'Command ' + i).join('\n'),
    }
    await useChat(page)
    await button(page, 'Show session controls').tap()
    await button(page, 'Live output').tap()
    const output = page.locator('pre.output')
    // The output shell can appear before the first live frame arrives.
    await output.filter({ hasText: 'Command 149' }).waitFor()
    const line = () => output.evaluate(el => {
      const top = el.closest('.thread').getBoundingClientRect().top - el.getBoundingClientRect().top
      return top / parseFloat(getComputedStyle(el).lineHeight)
    })
    await page.locator('.thread').evaluate(el => { el.scrollTop = 700 })
    await page.locator('.latest').waitFor()
    const before = await line()
    await openSettings(page)
    await slider(page, 'App text').fill('24')
    await closeSettings(page)
    assert.equal(await font(output), 21)
    assert.ok(Math.abs((await line()) - before) < 1)
    assert.ok(await page.locator('.latest').isVisible())
  })
}
