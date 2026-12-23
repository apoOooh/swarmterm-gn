import assert from 'node:assert/strict'
import { inventory } from './mobile-fixture.mjs'

const button = (page, name) => page.getByRole('button', { name, exact: true })
const sent = (f, op) => f.requests.filter(q => q.op === op)
const shot = (page, name) => process.env.CLI_SCREENSHOTS
  ? page.screenshot({ path: process.env.CLI_SCREENSHOTS + '/' + name + '.png' }) : undefined

const catalog = {
  commands: [
    { command: '/model', hint: 'Set the AI model for Claude Code', args: '[model]' },
    { command: '/effort', hint: 'Set effort level for model usage' },
    { command: '/release-notes-for-team', hint: 'Own skill: write the release notes', aliases: ['/notes'] },
    { command: '/team:deploy', hint: 'Own command: deploy the current branch' },
  ],
  models: [
    { value: 'opus', name: 'Opus 5.6', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'haiku', name: 'Haiku 5.5', efforts: [] },
  ],
}
const screen = [
  '▔'.repeat(44), '  Select model', '', '❯ 1. Opus 5.6      For complex work', '  2. Sonnet 5.6    Efficient for simple tasks',
  '  3. Haiku 5.5     Fastest for quick answers', '', '  ◐ medium effort  ←/→ to adjust', '',
  '  enter to save · esc to cancel',
].join('\n')

function options(agent = 'claude-code') {
  const snapshot = inventory()
  Object.assign(snapshot.workspaces[0].panes[1], {
    agent, slash: 'ready', model: { name: 'Opus 5.6', effort: 'medium' },
  })
  return { snapshot }
}
const pane = f => f.snapshot.workspaces[0].panes[1]

async function open(f) {
  await f.page.getByText('Remote access', { exact: true }).tap()
  await f.page.getByText('All tests passed.').waitFor()
}

export function registerCli(mobile) {
  mobile('cli model choices appear directly above effort and scroll in a short viewport', async f => {
    const { page } = f
    await page.setViewportSize({ width: 412, height: 780 })
    const submitted = Promise.withResolvers()
    f.respond = q => {
      if (q.op === 'slash.send') submitted.resolve()
      return q.op === 'command.list' ? { catalog } : {}
    }
    await open(f)
    await button(page, 'Show session controls').tap()
    await page.locator('.model-button').tap()
    const choices = page.locator('.model-choices')
    const haiku = choices.getByRole('button', { name: /Haiku 5.5/ })
    await haiku.waitFor()
    await shot(page, 'model-picker')
    // Playwright tap auto-scrolls. Check the original layout before any action.
    const layout = await choices.evaluate(el => {
      const effort = el.querySelector('[aria-label="Effort"]').getBoundingClientRect()
      const models = el.querySelector('[aria-label="Models"]').getBoundingClientRect()
      return { gap: effort.top - models.bottom, overflow: effort.bottom - el.getBoundingClientRect().bottom }
    })
    assert.ok(layout.gap >= 0 && layout.gap < 32 && layout.overflow <= 0, JSON.stringify(layout))
    await page.setViewportSize({ width: 412, height: 320 })
    await page.waitForFunction(() => {
      const el = document.querySelector('.model-choices')
      return el.scrollHeight > el.clientHeight
    })
    await button(choices, 'Open the CLI’s effort menu').scrollIntoViewIfNeeded()
    assert.ok(await choices.evaluate(el => el.scrollTop > 0 && el.scrollWidth <= el.clientWidth))
    await haiku.tap()
    await choices.waitFor({ state: 'detached' })
    await submitted.promise
    assert.deepEqual(sent(f, 'slash.send').map(q => q.text), ['/model haiku'])
  }, options())

  mobile('cli model choices keep effort reachable after a long model list', async f => {
    const { page } = f
    await page.setViewportSize({ width: 412, height: 780 })
    const extra = Array.from({ length: 14 }, (_, i) => ({
      name: 'Test model ' + i + ' extended-model-with-a-long-name', value: 'model-extended-variant-' + i, efforts: ['medium'],
    }))
    const models = [...catalog.models, ...extra]
    f.respond = q => q.op === 'command.list' ? { catalog: { ...catalog, models } } : {}
    await open(f)
    await button(page, 'Show session controls').tap()
    await page.locator('.model-button').tap()
    const choices = page.locator('.model-choices')
    await choices.getByRole('button', { name: /Test model 13/ }).waitFor()
    assert.ok(await choices.evaluate(el => el.scrollWidth <= el.clientWidth))
    await button(choices, 'high').tap()
    await choices.waitFor({ state: 'detached' })
    assert.deepEqual(sent(f, 'slash.send').map(q => q.text), ['/effort high'])
  }, options())

  mobile('cli model and effort stay readable beside the name, follow changes and can be changed', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 640 })
    f.respond = q => q.op === 'command.list' ? { catalog } : {}
    await open(f)
    await button(page, 'Show session controls').tap()
    const model = page.locator('.model-button')
    assert.deepEqual(await model.locator('span').allTextContents(), ['Opus 5.6', 'medium'])
    assert.ok(await model.evaluate(el => el.scrollWidth <= el.clientWidth))
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 320))
    await shot(page, 'header')
    await model.tap()
    const dialog = page.getByRole('dialog', { name: 'Model and effort' })
    await button(dialog, 'high').waitFor()
    assert.equal(await button(dialog, 'medium').getAttribute('aria-pressed'), 'true')
    await button(dialog, 'high').tap()
    await dialog.waitFor({ state: 'detached' })
    pane(f).model = { name: 'Opus 5.6', effort: 'high' }
    await f.push(f.snapshot)
    await model.getByText('high').waitFor()
    await model.tap()
    await dialog.getByRole('button', { name: /Haiku 5.5/ }).tap()
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(sent(f, 'slash.send').map(q => [q.text, q.agent, q.slash, q.confirmed]), [
      ['/effort high', 'claude-code', 'ready', undefined], ['/model haiku', 'claude-code', 'ready', undefined],
    ])
    Object.assign(pane(f), { status: 'working', action: 'turn', slash: undefined })
    await f.push(f.snapshot)
    await model.tap()
    await dialog.getByText('Wait until the agent is idle to change this.').waitFor()
    assert.ok(await button(dialog, 'low').isDisabled())
    await button(dialog, 'Close model and effort').tap()
    delete pane(f).model
    await f.push(f.snapshot)
    await model.waitFor({ state: 'detached' })
  }, options())

  mobile('cli command list comes from the PC with search, own skills and values', async f => {
    const { page } = f
    let asked = 0
    f.respond = q => q.op !== 'command.list' ? {} : asked++ ? { catalog } : { loading: true }
    await open(f)
    await button(page, 'Slash commands').tap()
    await page.getByText(/Asking the CLI for its commands/).waitFor()
    const names = page.locator('.slash-options code')
    await names.getByText('/team:deploy', { exact: true }).waitFor()
    assert.deepEqual((await names.allTextContents()).slice(0, 4), catalog.commands.map(c => c.command))
    await shot(page, 'slash')
    const field = page.locator('.composer textarea')
    await field.fill('/notes')
    assert.deepEqual(await names.allTextContents(), ['/release-notes-for-team'])
    await field.fill('/model h')
    assert.equal((await names.allTextContents())[0], '/model haiku')
    await names.first().tap()
    assert.equal(await field.inputValue(), '/model haiku')
    await button(page, 'Send').tap()
    await page.waitForFunction(() => document.querySelector('.composer textarea').value === '')
    assert.equal(sent(f, 'slash.send')[0].text, '/model haiku')
  }, options())

  mobile('cli menu opens after its command and takes keys, text and confirmed choices', async f => {
    const { page } = f
    await page.setViewportSize({ width: 360, height: 640 })
    f.content = (q, data) => q.text === 'live' ? { ...data, output: screen } : data
    let view = 1
    f.respond = async q => {
      if (q.op === 'slash.send') {
        pane(f).menu = { id: 'm1', view: 'v1' }
        // The inventory can overtake the acknowledgement.
        void f.push(f.snapshot)
        await new Promise(resolve => setTimeout(resolve, 100))
        return { note: 'Sent to CLI. Check Live output for the result.' }
      }
      if (q.op === 'pane.read') return { output: screen + '\nview ' + view }
      if (q.op !== 'menu.key') return {}
      if (q.key === 'escape') {
        delete pane(f).menu
        return { output: 'Kept model as Opus 5.6' }
      }
      pane(f).menu = { id: 'm1', view: 'v' + ++view, ...(q.key === 'tab' ? { confirm: true } : {}) }
      return { output: screen + '\nview ' + view, menu: pane(f).menu }
    }
    await open(f)
    const field = page.locator('.composer textarea')
    await field.fill('/model')
    await button(page, 'Send').tap()
    // No tap: the phone goes to the live screen by itself.
    await page.locator('.output').getByText('Select model').waitFor()
    await button(page, 'Down').waitFor()
    assert.equal(await field.count(), 0)
    for (const name of ['Esc', 'Tab', 'Up', 'Down', 'Left', 'Right', 'Space', 'Backspace', 'Enter', 'Keyboard']) {
      const box = await button(page, name).boundingBox()
      assert.ok(box.height >= 44 && box.x >= 0 && box.x + box.width <= 360, name)
    }
    await shot(page, 'menu')
    await button(page, 'Down').tap()
    await page.locator('.output').getByText('view 2').waitFor()
    await button(page, 'Enter').tap()
    await page.locator('.output').getByText('view 3').waitFor()
    await button(page, 'Keyboard').tap()
    await page.getByLabel('Text for the menu').fill('s')
    await button(page, 'Type').tap()
    await page.locator('.output').getByText('view 4').waitFor()
    assert.equal(await page.getByLabel('Text for the menu').inputValue(), '')
    await button(page, 'Tab').tap()
    await page.locator('.output').getByText('view 5').waitFor()
    await button(page, 'Enter').tap()
    const dialog = page.getByRole('dialog', { name: 'Confirm this choice?' })
    await dialog.locator('.question-selected').filter({ hasText: 'Opus 5.6' }).waitFor()
    assert.match(await dialog.locator('pre').textContent(), /view 5/)
    await button(dialog, 'Cancel').tap()
    await button(page, 'Enter').tap()
    await button(dialog, 'Send to menu').tap()
    await page.locator('.output').getByText('view 6').waitFor()
    await button(page, 'Esc').tap()
    await field.waitFor()
    assert.deepEqual(sent(f, 'menu.key').map(q => [q.key ?? q.text, q.menu, q.view, q.confirmed]), [
      ['down', 'm1', 'v1', undefined], ['enter', 'm1', 'v2', undefined], ['s', 'm1', 'v3', undefined],
      ['tab', 'm1', 'v4', undefined], ['enter', 'm1', 'v5', true], ['escape', 'm1', 'v6', undefined],
    ])
  }, options())

  mobile('cli menu follows the selection above the keyboard without locking the keys', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 640 })
    f.content = (q, data) => q.text === 'live' ? { ...data, output: screen } : data
    await open(f)
    pane(f).menu = { id: 'm1', view: 'v1', confirm: true }
    await f.push(f.snapshot)
    await button(page, 'Open menu').tap()
    await button(page, 'Keyboard').tap()
    await page.getByLabel('Text for the menu').fill('opus')
    await page.setViewportSize({ width: 320, height: 400 })
    await page.waitForFunction(() => {
      const line = document.querySelector('.output .question-selected')?.getBoundingClientRect()
      const box = document.querySelector('.thread')?.getBoundingClientRect()
      return document.documentElement.style.getPropertyValue('--height') === '400px' &&
        line && box && line.top >= box.top - 1 && line.bottom <= box.bottom + 1
    })
    assert.ok(await button(page, 'Enter').isEnabled())
    assert.equal(await button(page, '↓ Latest').count(), 0)
  }, options('codex'))

  mobile('cli menu opened on the PC never moves the phone and offers a way in', async f => {
    const { page } = f
    await open(f)
    await page.locator('.composer textarea').fill('draft')
    pane(f).menu = { id: 'm1', view: 'v1', confirm: true }
    await f.push(f.snapshot)
    await button(page, 'Open menu').waitFor()
    await page.getByText('All tests passed.').waitFor()
    await button(page, 'Open menu').tap()
    f.respond = q => q.op === 'pane.read' ? { error: 'Unavailable' } : {}
    await button(page, 'Enter').tap()
    const dialog = page.getByRole('dialog', { name: 'Confirm this choice?' })
    await dialog.getByRole('status').waitFor()
    assert.ok(await button(dialog, 'Send to menu').isDisabled())
    // Another screen needs another decision.
    pane(f).menu = { id: 'm1', view: 'v2', confirm: true }
    await f.push(f.snapshot)
    await dialog.waitFor({ state: 'detached' })
    delete pane(f).menu
    await f.push(f.snapshot)
    await page.locator('.composer textarea').waitFor()
    assert.equal(await page.locator('.composer textarea').inputValue(), 'draft')
    assert.equal(sent(f, 'menu.key').length, 0)
  }, options('codex'))
}
