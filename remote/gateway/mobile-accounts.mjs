import assert from 'node:assert/strict'
import { inventory } from './mobile-fixture.mjs'

const button = (page, name) => page.getByRole('button', { name, exact: true })
async function open(f, agent = 'codex') {
  const snapshot = inventory()
  const at = Date.now() - 600000
  const seconds = Math.floor(at / 1000)
  snapshot.launch = [{ agent, usageAvailable: true, accounts: [
    { id: 'a', name: 'Work', usage: { at,
      fiveHour: { pct: 32, resetsAt: seconds + 13370 }, sevenDay: { pct: 67, resetsAt: seconds + 334000 } } },
    { id: 'b', name: 'Personal', usage: { at: Date.now(), fiveHour: { pct: 0 } } },
    { id: 'c', name: 'Design and development '.repeat(2) },
  ] }]
  const pane = snapshot.workspaces[0].panes[1]
  pane.agent = agent
  pane.account = { revision: 'r', current: 'a', canSwitch: true, pooled: true }
  f.snapshot = snapshot
  await f.push(snapshot)
  await f.page.getByText('Remote access', { exact: true }).click()
  await f.page.getByText('All tests passed.').waitFor()
  assert.ok(await f.page.locator('.pane-account').isHidden())
  await button(f.page, 'Show session controls').click()
  await f.page.locator('.pane-account').waitFor()
  return pane
}

export function registerAccounts(mobile) {
  mobile('pane accounts show resets, preserve drafts and withdraw stale consent at 320px', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 680 })
    const pane = await open(f)
    const bar = page.locator('.pane-account')
    assert.match(await bar.textContent(), /Work.*5h 32%.*7d 67%/)
    const screenshot = process.env.REMOTE_ACCOUNT_SCREEN
    if (screenshot) await page.screenshot({ path: screenshot + '-chat.png' })
    await page.getByLabel('Message codex').fill('My draft')
    await bar.click()
    const picker = page.getByRole('dialog')
    await picker.getByText('Updated 10 min ago').waitFor()
    assert.equal(await picker.getByText(/Resets /).count(), 2)
    assert.equal(await picker.getByText('Unavailable').count(), 3)
    assert.equal(await picker.evaluate(el => el.scrollWidth <= el.clientWidth), true)
    if (screenshot) await page.screenshot({ path: screenshot + '-picker.png' })
    await page.setViewportSize({ width: 320, height: 310 })
    // The dialog follows visualViewport resize, which can arrive after setViewportSize.
    await page.waitForFunction(() => {
      const picker = document.querySelector('.account-picker')
      return picker && picker.getBoundingClientRect().bottom <= 310
    })
    const close = button(page, 'Close accounts')
    assert.equal(await close.locator('svg').isVisible(), true)
    assert.equal(await picker.locator('.account-list').evaluate(el => el.scrollHeight > el.clientHeight), true)
    await picker.getByText('Personal').click()
    await page.getByText(/leaves its account pool/).waitFor()
    await button(page, 'Cancel').click()
    assert.equal(await page.getByLabel('Message codex').inputValue(), 'My draft')
    await page.getByLabel('Message codex').focus()
    await button(page, 'Send').click({ trial: true })
    await button(page, 'Show session controls').tap()
    await bar.click()
    await close.tap()
    assert.equal(await page.getByLabel('Message codex').inputValue(), 'My draft')
    await page.setViewportSize({ width: 320, height: 680 })
    await bar.click()
    await picker.getByText('Personal').click()
    await button(page, 'Switch account').waitFor()
    pane.account.revision = 'r2'
    await f.push(f.snapshot)
    await picker.waitFor({ state: 'hidden' })
    assert.equal(f.requests.filter(q => q.op === 'account.switch').length, 0)
    await bar.click()
    await picker.getByText('Personal').click()
    const confirmed = Promise.withResolvers()
    f.respond = q => { if (q.op === 'account.switch') confirmed.resolve(q); return {} }
    await button(page, 'Switch account').click()
    const { id, ...request } = await confirmed.promise
    assert.deepEqual(request, { op: 'account.switch', agent: 'codex', account: 'b', accountRevision: 'r2',
      generation: 'g1', workspaceId: 'w', paneId: 'p' })
  })

  mobile('pane accounts recover waiting input and a draft after a confirmed switch', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 680 })
    const pane = await open(f)
    Object.assign(pane, { status: 'blocked', action: 'pick', input: 'wait', question: 'Approve changes?' })
    await f.push(f.snapshot)
    await page.getByText('Approve changes?').waitFor()
    const field = page.getByLabel('Message codex')
    const confirmed = Promise.withResolvers()
    f.respond = q => {
      if (q.op === 'account.switch') confirmed.resolve(q)
      return q.op === 'prompt.send' ? { waitingForInput: true } : {}
    }
    await field.fill('Wait for chat')
    await button(page, 'Send').click()
    await page.getByRole('region', { name: 'Waiting messages' }).getByText('Wait for chat').waitFor()
    await field.fill('Unsent draft')
    await field.press('Escape')
    if (process.env.REMOTE_ACCOUNT_SCREEN)
      await page.screenshot({ path: process.env.REMOTE_ACCOUNT_SCREEN + '-waiting.png' })
    await page.locator('.pane-account').click()
    await page.getByRole('dialog').getByText('Personal').click()
    await button(page, 'Switch account').click()
    assert.equal((await confirmed.promise).action, 'pick')
    Object.assign(pane, { status: 'idle', generation: 'new', action: undefined, input: undefined, question: undefined })
    Object.assign(pane.account, { current: 'b', revision: 'new' })
    await f.push(f.snapshot)
    await page.locator('.pane-account').getByText('Personal').waitFor()
    await page.getByText('Not sent · Previous message').waitFor()
    assert.deepEqual(await page.locator('.previous textarea').evaluateAll(rows => rows.map(row => row.value)),
      ['Wait for chat', 'Unsent draft'])
    assert.equal(await field.inputValue(), '')
    assert.equal(f.requests.filter(q => q.op === 'prompt.send').length, 1)
  })

  mobile('pane accounts explain Claude holds and guard cancellation', async f => {
    const { page } = f
    const pane = await open(f, 'claude-code')
    pane.status = 'blocked'
    pane.action = 'question'
    pane.question = 'Approve this action?'
    pane.account.pending = { target: 'b', hold: 'agent-working' }
    pane.account.revision = 'queued'
    await f.push(f.snapshot)
    await page.locator('.pane-account').getByText('Queued').click()
    await page.getByText(/Queued · Personal · Agent working/).waitFor()
    await button(page, 'Cancel switch').click()
    await page.getByText('Cancel queued switch?').waitFor()
    const confirmed = Promise.withResolvers()
    f.respond = q => { confirmed.resolve(q); return {} }
    await button(page, 'Cancel switch').click()
    const q = await confirmed.promise
    assert.equal(q.op, 'account.cancel')
    assert.equal(q.accountRevision, 'queued')
    assert.equal(q.account, 'b')
    assert.equal(f.requests.some(q => q.op === 'account.refresh'), false)
  })
}
