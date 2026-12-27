import assert from 'node:assert/strict'
import { inventory } from './mobile-fixture.mjs'

const button = (page, name) => page.getByRole('button', { name, exact: true })
const writes = f => f.requests.filter(q => q.op !== 'watch' && q.op !== 'command.list')
async function submitted(f, expected = 1) {
  // Drafts clear optimistically, before the encrypted request reaches the PC.
  await f.page.waitForFunction(() => document.querySelector('.composer textarea').value === '')
  await f.untilRequest(() => writes(f).length >= expected)
}

async function open(f) {
  await f.page.getByText('Remote access', { exact: true }).tap()
  await f.page.getByText('All tests passed.').waitFor()
  return f.page.locator('.composer textarea')
}

function snapshot(agent) {
  const snapshot = inventory()
  Object.assign(snapshot.workspaces[0].panes[1], { agent, slash: 'ready' })
  return { snapshot }
}

export function registerSlash(mobile) {
  mobile('working Codex shows Queue before compacting after the turn', async f => {
    const field = await open(f)
    Object.assign(f.snapshot.workspaces[0].panes[1], { status: 'working', action: 'current', slash: 'work' })
    await f.push(f.snapshot)
    await field.fill('/compact')
    await f.page.getByText('Codex will compact the conversation after this task finishes.').waitFor()
    await button(f.page, 'Queue').tap()
    await submitted(f)
    assert.equal(writes(f)[0].text, '/compact')
  }, snapshot('codex'))

  for (const agent of ['codex', 'claude-code']) {
    const setup = snapshot(agent)
    Object.assign(setup.snapshot.workspaces[0].panes[1], { status: 'working', action: 'current' })
    mobile('slash opens and submits during active ' + agent + ' work', async f => {
      const field = await open(f)
      await button(f.page, 'Slash commands').tap()
      await field.fill('/model')
      await button(f.page, 'Send').tap()
      await submitted(f)
      assert.deepEqual(writes(f).map(q => [q.op, q.text, q.action, q.slash]),
        [['slash.send', '/model', 'current', 'ready']])
    }, setup)
  }

  mobile('slash discovery, search and Send stay separate on narrow screens', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 446 })
    const field = await open(f)
    const send = button(page, 'Send')
    await button(page, 'Slash commands').tap()
    assert.equal(await field.inputValue(), '/')
    assert.ok(await field.evaluate(el => el === document.activeElement))
    assert.ok(await send.isDisabled())
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 320))
    if (process.env.SLASH_SCREENSHOT) await page.screenshot({ path: process.env.SLASH_SCREENSHOT })
    await field.fill('/persistence')
    const options = page.locator('.slash-options code')
    assert.deepEqual(await options.allTextContents(), ['/persistent'])
    await page.getByText('Change persistent mode').first().waitFor()
    await options.tap()
    assert.equal(await field.inputValue(), '/persistent')
    assert.equal(writes(f).length, 0)
    await send.tap()
    const dialog = page.getByRole('dialog')
    await button(dialog, 'Cancel').tap()
    assert.equal(await field.inputValue(), '/persistent')
    await send.tap()
    await button(dialog, 'Change mode').tap()
    await submitted(f)
    assert.deepEqual(writes(f).map(({ op, text, agent, slash, confirmed, generation }) =>
      [op, text, agent, slash, confirmed, generation]), [['slash.send', '/persistent', 'codex', 'ready', true, 'g1']])
    await field.fill('/goal')
    await page.getByText('/goal <objective>', { exact: true }).tap()
    assert.equal(await field.inputValue(), '/goal ')
    assert.ok(await send.isDisabled())
    await page.keyboard.insertText('finish tests')
    await send.tap()
    await submitted(f, 2)
    assert.equal(writes(f)[1].text, '/goal finish tests')
    assert.equal(writes(f)[1].confirmed, undefined)
  }, snapshot('codex'))

  mobile('slash falls back to suggestions, sends any command and disarms changed consent', async f => {
    const { page } = f
    const field = await open(f)
    await button(page, 'Show session controls').click()
    await button(page, 'Live output').tap()
    await field.fill('/')
    await page.getByText(/The CLI did not report its commands/).waitFor()
    const names = await page.locator('.slash-options code').allTextContents()
    for (const name of ['/model', '/effort', '/permissions']) assert.ok(names.includes(name))
    assert.ok(!names.includes('/persistent'))
    const send = button(page, 'Send')
    for (const draft of ['/', '/goal clear\n', ' /cost', '/a/b', '/-x']) {
      await field.fill(draft)
      assert.ok(await send.isDisabled())
    }
    await field.fill('/exit')
    await send.tap()
    await button(page.getByRole('dialog', { name: 'Exit the CLI?' }), 'Cancel').tap()
    await field.fill('/goal clear')
    await send.tap()
    const dialog = page.getByRole('dialog', { name: 'Clear goal?' })
    await dialog.getByText('/goal clear', { exact: true }).waitFor()
    const pane = f.snapshot.workspaces[0].panes[1]
    pane.slash = 'changed'
    await f.push(f.snapshot)
    await dialog.waitFor({ state: 'detached' })
    assert.equal(writes(f).length, 0)
    assert.equal(await field.inputValue(), '/goal clear')
    await field.fill('/brand-new --now')
    await page.getByText('Not in the list. It is sent to the CLI as typed.').waitFor()
    await send.tap()
    await submitted(f)
    assert.deepEqual([writes(f)[0].op, writes(f)[0].slash, writes(f)[0].text, writes(f)[0].confirmed],
      ['slash.send', 'changed', '/brand-new --now', undefined])
  }, snapshot('claude-code'))

  mobile('slash keeps a draft after an unexpected hold response and never releases it', async f => {
    const { page } = f
    const field = await open(f)
    f.respond = () => ({ waitingForInput: true })
    await field.fill('/diff')
    await button(page, 'Send').tap()
    await page.getByText('Command not sent. Review the pane before trying again.').waitFor()
    Object.assign(f.snapshot.workspaces[0].panes[1], { status: 'working', action: 'later', slash: undefined })
    await f.push(f.snapshot)
    await button(page, 'Interrupt agent').waitFor()
    Object.assign(f.snapshot.workspaces[0].panes[1], { status: 'idle', action: undefined, slash: 'ready-again' })
    await f.push(f.snapshot)
    await button(page, 'Interrupt agent').waitFor({ state: 'detached' })
    assert.equal(await field.inputValue(), '/diff')
    assert.equal(writes(f).length, 1)
  }, snapshot('codex'))

  mobile('slash loses a confirmed acknowledgement and requires new consent after reconnect', async f => {
    const { page } = f
    const field = await open(f)
    const request = Promise.withResolvers()
    f.respond = q => q.op === 'slash.send' ? request.resolve(q) : {}
    const send = button(page, 'Send')
    const confirm = button(page.getByRole('dialog'), 'Change mode')
    await field.fill('/persistent')
    await send.tap()
    await confirm.tap()
    const first = await request.promise
    f.disconnect()
    await page.getByText(/Connecting to PC/).waitFor()
    f.snapshot.workspaces[0].panes[1].slash = 'fresh'
    f.respond = () => ({})
    await page.getByText('All tests passed.').waitFor()
    await f.push({ id: first.id })
    await page.getByText(/Send unconfirmed/).waitFor()
    assert.equal(await field.inputValue(), '/persistent')
    assert.equal(writes(f).length, 1)
    await send.tap()
    await confirm.waitFor()
    assert.equal(writes(f).length, 1)
    await confirm.tap()
    await submitted(f, 2)
    assert.deepEqual(writes(f).map(q => [q.op, q.text, q.confirmed, q.slash]), [
      ['slash.send', '/persistent', true, 'ready'], ['slash.send', '/persistent', true, 'fresh'],
    ])
  }, snapshot('codex'))

  mobile('slash never falls back to messages or held input on legacy and blocked panes', async f => {
    const { page } = f
    const field = await open(f)
    await field.fill('/goal clear')
    const send = button(page, 'Send')
    assert.ok(await send.isDisabled())
    const pane = f.snapshot.workspaces[0].panes[1]
    Object.assign(pane, { status: 'blocked', action: 'current', input: 'wait', slash: 'stale' })
    await f.push(f.snapshot)
    await page.getByText('Finish the open prompt before sending a command.').waitFor()
    assert.ok(await send.isDisabled())
    assert.equal(writes(f).length, 0)
    await field.fill('normal /draft')
    await button(page, 'Queue').tap()
    await submitted(f)
    assert.equal(writes(f)[0].op, 'prompt.send')
  })
}
