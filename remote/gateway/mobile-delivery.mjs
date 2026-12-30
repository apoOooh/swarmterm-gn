import assert from 'node:assert/strict'
import { inventory } from './mobile-fixture.mjs'

const button = (page, name) => page.getByRole('button', { name, exact: true })
const pane = f => f.snapshot.workspaces[0].panes[1]
const writes = f => f.requests.filter(q => q.op !== 'watch')
const actions = f => writes(f).filter(q => q.op !== 'pane.read')

async function open(f) {
  await f.page.getByText('Remote access', { exact: true }).tap()
  await f.page.getByText('All tests passed.').waitFor()
  return f.page.getByLabel('Message codex')
}
async function change(f, update) {
  Object.assign(pane(f), update)
  await f.push(f.snapshot)
}
async function fits(page) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
}

function dialogOpen(status) {
  const snapshot = inventory()
  Object.assign(snapshot.workspaces[0].panes[1], {
    status, action: 'turn', menu: { id: 'm1', view: 'v1', confirm: true, held: 'dialog' },
  })
  return { snapshot }
}

export function registerDelivery(mobile) {
  mobile('a reattached chat shows messages alongside the saved conversation label', async f => {
    await change(f, { historyPreview: true })
    await open(f)
    const notice = f.page.getByText(/Last saved conversation/)
    await notice.waitFor()
    await f.page.locator('.thread').getByText('All tests passed.').waitFor()
    await fits(f.page)
    await change(f, { historyPreview: undefined })
    await notice.waitFor({ state: 'hidden' })
    await f.page.locator('.thread').getByText('All tests passed.').waitFor()
  })

  mobile('receipt uses the closest boundary when a repeated send reaches history first', async f => {
    const field = await open(f)
    const thread = f.page.locator('.thread')
    const messages = [
      { role: 'user', text: 'Run the tests.', key: '1' },
      { role: 'assistant', text: 'All tests passed.', key: '2' },
    ]
    const update = () => f.push({ id: 'content', target: 'w/p', generation: 'g1', page: { found: true, messages } })
    for (const response of ['Still working', 'Retry received']) {
      await field.fill('Retry')
      await button(f.page, 'Send').tap()
      await thread.locator('.user').last().getByLabel('Sent to pane').waitFor()
      if (response === 'Retry received') messages.push({ role: 'user', text: 'Retry', key: '4' })
      messages.push({ role: 'assistant', text: response, key: response })
      await update()
      await thread.getByText(response).waitFor()
    }
    const repeats = thread.locator('.user').filter({ hasText: 'Retry' })
    assert.equal(await repeats.count(), 2)
    assert.equal(await repeats.first().getByLabel('Sent to pane').count(), 1)
    assert.equal(await repeats.last().getByLabel('In conversation').count(), 1)
    for (const width of [320, 412, 1060]) {
      await f.page.setViewportSize({ width, height: 720 })
      for (const enabled of [false, true]) {
        await f.page.evaluate(on => document.body.classList.toggle('chat-timestamps', on), enabled)
        const marks = await repeats.locator('button.receipt-help').evaluateAll(nodes => nodes.map(node => {
          const box = node.getBoundingClientRect()
          const icon = node.querySelector('svg').getBoundingClientRect()
          const header = node.closest('small').getBoundingClientRect()
          return box.width >= 44 && box.height >= 44 && Math.abs(header.right - icon.right) < 1 &&
            Math.abs(header.top + header.height / 2 - icon.top - icon.height / 2) < 1
        }))
        assert.deepEqual(marks, [true, true], 'Receipt alignment at ' + width + ' with timestamps ' + enabled)
      }
    }
    const help = repeats.last().getByLabel('In conversation')
    await help.tap()
    await help.getByText('The message appears in the saved conversation.').waitFor()
    await fits(f.page)
  })

  mobile('receipt leaves a long Claude answer visible before a second send', async f => {
    const { page } = f
    await page.setViewportSize({ width: 844, height: 390 })
    await page.getByText('Remote access', { exact: true }).tap()
    await page.getByText('All tests passed.').waitFor()
    await page.getByLabel('Message claude-code').fill('Status overview')
    await button(page, 'Send').tap()
    const thread = page.locator('.thread')
    await thread.getByLabel('Sent to pane').waitFor()
    const messages = [
      { role: 'user', text: 'Run the tests.', key: '1' },
      { role: 'assistant', text: 'All tests passed.', key: '2' },
      { role: 'assistant', text: 'Overview follows', key: '4' },
      { role: 'assistant', text: 'Detailed status. '.repeat(165) + 'End of overview.', key: '5' },
    ]
    await f.push({ id: 'content', target: 'w/p', generation: 'g1', page: { found: true, messages } })
    const answer = thread.locator('[data-message="5"]')
    await answer.waitFor()
    const state = await thread.evaluate(el => {
      const row = el.querySelector('[data-message="5"]')
      const prompt = el.querySelector('[data-message^="outgoing-"]')
      return { answerBottom: row.getBoundingClientRect().bottom - el.getBoundingClientRect().top,
        visibleHeight: el.clientHeight, promptBeforeAnswer: !!(prompt.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) }
    })
    assert.ok(state.promptBeforeAnswer && state.answerBottom > 0 && state.answerBottom <= state.visibleHeight + 1,
      JSON.stringify(state))
    assert.equal(writes(f).length, 1)
  }, { snapshot: (() => {
    const snapshot = inventory()
    snapshot.workspaces[0].panes[1].agent = 'claude-code'
    return snapshot
  })() })

  mobile('receipt keeps a missing queued prompt ahead of the next confirmed send', async f => {
    const field = await open(f)
    const thread = f.page.locator('.thread')
    const first = 'Status overview'
    const second = 'Give me a status overview'
    for (const text of [first, second]) {
      await field.fill(text)
      await button(f.page, 'Send').tap()
      await thread.locator('.user').filter({ hasText: text }).getByLabel('Sent to pane').waitFor()
    }
    const messages = [
      { role: 'user', text: 'Run the tests.', key: '1' },
      { role: 'assistant', text: 'All tests passed.', key: '2' },
      { role: 'user', text: second, key: '5' },
    ]
    const update = () => f.push({ id: 'content', target: 'w/p', generation: 'g1', page: { found: true, messages } })
    await update()
    await thread.getByLabel('In conversation').waitFor()
    const order = () => thread.locator('.user > div').allTextContents()
    assert.deepEqual(await order(), ['Run the tests.', first, second])
    messages.splice(2, 0, { role: 'user', text: first, key: '3' },
      { role: 'assistant', text: 'Overview follows', key: '4' })
    await update()
    await thread.getByLabel('In conversation').nth(1).waitFor({ timeout: 3000 })
    assert.deepEqual(await order(), ['Run the tests.', first, second])
  })

  mobile('receipt replaces the empty state while the first transcript is delayed', async f => {
    const { page } = f
    await page.getByText('Remote access', { exact: true }).tap()
    await page.getByText('No messages yet.').waitFor()
    await page.getByLabel('Message codex').fill('My first message')
    await button(page, 'Send').tap()
    const thread = page.locator('.thread')
    await thread.getByLabel('Sent to pane').waitFor()
    assert.equal(await thread.getByText('No messages yet.').count(), 0)
    await f.push({ id: 'content', target: 'w/p', generation: 'g1', page: {
      found: true, messages: [{ role: 'user', text: 'My first message', key: 'first' }],
    } })
    await thread.getByLabel('In conversation').waitFor()
    assert.equal(await thread.locator('.user').count(), 1)
  }, { content: (_, data) => ({ ...data, page: { found: false, absent: true, messages: [] } }) })

  mobile('a queue that clears between snapshots cannot leave a permanent queued receipt', async f => {
    const field = await open(f)
    f.respond = () => ({ queued: true })
    await field.fill('Transient queue')
    await button(f.page, 'Send').tap()
    const bubble = f.page.locator('.thread .user').filter({ hasText: 'Transient queue' })
    await bubble.getByLabel('Queued in CLI').waitFor()
    await bubble.getByLabel('Sent to pane').waitFor({ timeout: 8000 })
    assert.deepEqual(actions(f).map(q => q.op), ['prompt.send'])
  })

  mobile('receipt binds queued text to the original generation through Send queued and a delayed history page', async f => {
    const { page } = f
    await page.setViewportSize({ width: 360, height: 666 })
    const field = await open(f)
    await change(f, { status: 'working', action: 'current' })
    const text = 'Could you check this first?'
    f.respond = q => q.op === 'prompt.send' ? { queued: true } : q.op === 'pane.read' ? { output: text } : {}
    await field.fill(text)
    await button(page, 'Send').tap()
    const bubble = page.locator('.thread .user').filter({ hasText: text })
    await bubble.getByLabel('Queued in CLI').waitFor()
    await change(f, { cliQueue: { id: 'my-queue', steer: true } })
    const now = button(page, 'Send queued')
    await now.waitFor()
    if (process.env.REMOTE_RECEIPT_SCREEN) await page.screenshot({ path: process.env.REMOTE_RECEIPT_SCREEN })
    await now.tap()
    await button(page.getByRole('dialog'), 'Send queued').tap()
    await page.getByRole('dialog').waitFor({ state: 'detached' })
    await change(f, { cliQueue: undefined })
    await f.push({ id: 'content', target: 'w/p', generation: 'g1', page: {
      found: true, messages: [
        { role: 'assistant', text: 'All tests passed.', key: '2' },
        { role: 'user', text, key: '3' },
      ],
    } })
    await bubble.getByLabel('In conversation').waitFor()
    assert.equal(await bubble.count(), 1)
    assert.deepEqual(actions(f).map(q => [q.op, q.text]), [['prompt.send', text], ['queue.steer', undefined]])
    await change(f, { generation: 'other' })
    await bubble.waitFor({ state: 'detached' })
  })

  mobile('receipt shows immediately, distinguishes queued and matches only the new identical turn', async f => {
    const { page } = f
    const field = await open(f)
    const pending = Promise.withResolvers()
    f.respond = () => pending.promise
    await field.fill('Run the tests.')
    await button(page, 'Send').tap()
    const bubbles = page.locator('.thread .user')
    try {
      await bubbles.getByLabel('Sending', { exact: true }).waitFor({ timeout: 2000 })
      assert.equal(await field.inputValue(), '')
      assert.equal(await bubbles.count(), 2)
    } finally { pending.resolve({ queued: true }) }
    await bubbles.getByLabel('Queued in CLI').waitFor()
    const messages = [
      { role: 'user', text: 'Run the tests.', key: '1' },
      { role: 'assistant', text: 'All tests passed.', key: '2' },
      { role: 'user', text: 'Run the tests.', key: '3' },
    ]
    await f.push({ id: 'content', target: 'w/p', generation: 'g1', page: { found: true, messages } })
    await bubbles.last().getByLabel('In conversation').waitFor()
    assert.equal(await bubbles.count(), 2)
    assert.equal(await bubbles.first().locator('.receipt').count(), 0)
  })

  mobile('receipt survives delayed history, vanishes on refusal', async f => {
    const field = await open(f)
    await field.fill('First')
    await button(f.page, 'Send').tap()
    await f.page.locator('.thread').getByLabel('Sent to pane').waitFor()
    f.respond = () => ({ error: 'Not sent. Review this message.' })
    await field.fill('Second')
    await button(f.page, 'Send').tap()
    await f.page.getByText('Not sent. Review this message.').waitFor()
    assert.equal(await f.page.locator('.thread .user').count(), 2)
    assert.equal(await field.inputValue(), 'Second')
  })

  mobile('receipt ignores a repeated user message after an empty watch', async f => {
    const field = await open(f)
    const watch = messages => f.push({ id: 'content', target: 'w/p', generation: 'g1', page: { found: true, messages } })
    await watch([])
    await field.fill('Run the tests.')
    await button(f.page, 'Send').tap()
    const thread = f.page.locator('.thread')
    await thread.getByLabel('Sent to pane').waitFor()
    await watch([
      { role: 'user', text: 'Run the tests.', key: '1' },
      { role: 'assistant', text: 'All tests passed.', key: '2' },
      { role: 'assistant', text: 'Another result', key: '3' },
    ])
    await thread.getByText('Another result').waitFor()
    assert.equal(await thread.getByLabel('Sent to pane').count(), 1)
    assert.equal(await thread.getByLabel('In conversation').count(), 0)
  })

  mobile('scrollback reads earlier terminal rows without sending keys and holds position until Latest', async f => {
    const { page } = f
    await open(f)
    await button(page, 'Show session controls').tap()
    await button(page, 'Live output').tap()
    await page.getByText('12 passed').waitFor()
    await f.push({ id: 'content', target: 'w/p', generation: 'g1', output: 'A\nB\nC\nD', olderOutput: 77 })
    const rows = prefix => Array.from({ length: 120 }, (_, i) => prefix + ' ' + i).join('\n')
    f.respond = q => q.offset === 77 ? { scrollback: rows('recent'), olderOutput: 88 } : { scrollback: rows('early') }
    await button(page, 'Earlier output').tap()
    const box = page.locator('.thread')
    await box.getByText(/recent 119/).waitFor()
    await box.evaluate(el => { el.scrollTop = 100 })
    const before = await box.evaluate(el => el.scrollTop)
    await f.push({ id: 'content', target: 'w/p', generation: 'g1', output: 'newest output' })
    await box.evaluate(el => {
      el.scrollTop = 0
      for (const [type, y] of [['touchstart', 100], ['touchmove', 150]]) {
        const event = new Event(type, { bubbles: true })
        Object.defineProperty(event, 'touches', { value: [{ clientY: y }] })
        el.dispatchEvent(event)
      }
    })
    await box.getByText(/early 119/).waitFor()
    assert.ok(await box.evaluate(el => el.scrollTop) > before)
    assert.equal(await box.getByText('newest output').count(), 0)
    await button(page, '↓ Latest').tap()
    await box.getByText('newest output').waitFor()
    assert.deepEqual(writes(f).map(q => [q.op, q.offset]), [['pane.read', 77], ['pane.read', 88]])
  })

  mobile('scrollback pages a clipped Claude dialog without moving the selection or confirming', async f => {
    const { page } = f
    await page.setViewportSize({ width: 412, height: 780 })
    await open(f)
    const menu = { id: 'm1', view: 'v1', confirm: true, pages: true, held: 'request' }
    await change(f, { agent: 'claude-code', status: 'blocked', action: 'ask', input: 'wait', menu })
    await button(page, 'Show screen').tap()
    await page.getByText('12 passed').waitFor()
    const end = 'Looks good — save it\n❯ Discard and exit\n↑ 115 more lines\nenter to confirm · esc to cancel'
    await f.push({ id: 'content', target: 'w/p', generation: 'g1', output: end })
    await page.getByText(/115 more lines/).waitFor()
    f.respond = q => q.key === 'pageUp'
      ? { menu: { ...menu, review: true, view: 'v2' }, output: 'Earlier explanation\nWaiting for your answer (ctrl+end) ↓' }
      : { menu: { ...menu, view: 'v3' }, output: end }
    await button(page, 'Page up').tap()
    await page.getByText(/Earlier explanation/).waitFor()
    assert.equal(await button(page, 'Enter').count(), 0)
    assert.equal(await button(page, 'Decline').count(), 0)
    assert.ok(await button(page, 'Page up').isEnabled())
    await button(page, 'Page down').tap()
    await page.getByText(/115 more lines/).waitFor()
    await button(page, 'Enter').waitFor()
    await fits(page)
    assert.deepEqual(writes(f).map(q => [q.key, q.view, q.confirmed]), [
      ['pageUp', 'v1', undefined], ['pageDown', 'v2', undefined],
    ])
  })

  mobile('delivery CLI queue requires confirmation on the current queue and never resends text', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 640 })
    await open(f)
    const cliQueue = { id: 'q1', count: 2, steer: true }
    await change(f, { status: 'working', action: 'task', cliQueue })
    const region = page.getByRole('region', { name: 'CLI queue' })
    await region.getByText('2 queued in the CLI').waitFor()
    await fits(page)
    f.respond = q => q.op === 'pane.read' ? { output: 'Working on task' } : { note: 'Shortcut delivered' }
    await button(region, 'Send queued').tap()
    const dialog = page.getByRole('dialog', { name: 'Send queued messages now?' })
    await dialog.getByText('Working on task').waitFor()
    await dialog.getByText(/2 queued in the CLI/).waitFor()
    await change(f, { cliQueue: { ...cliQueue, id: 'q2' } })
    await dialog.waitFor({ state: 'detached' })
    assert.equal(actions(f).length, 0)
    await button(region, 'Send queued').tap()
    await button(dialog, 'Send queued').tap()
    await page.getByText('Shortcut delivered').waitFor()
    assert.deepEqual(actions(f).map(q => [q.op, q.queue, q.confirmed, q.text]), [['queue.steer', 'q2', true, undefined]])
    await change(f, { cliQueue: { id: 'q3' } })
    await button(region, 'Send queued').waitFor({ state: 'detached' })
  })

  mobile('delivery refusal keeps an editable message without claiming an unconfirmed send', async f => {
    const { page } = f
    const field = await open(f)
    const error = 'Not sent. A menu or dialog is open in this pane. Close it with Esc, then send again.'
    f.respond = () => ({ error })
    await field.fill('Keep me')
    await button(page, 'Send').tap()
    await page.getByText(error).waitFor()
    assert.equal(await field.inputValue(), 'Keep me')
    assert.equal(await page.getByText(/Send unconfirmed/).count(), 0)
  })

  mobile('delivery behind a dialog the CLI opened itself keeps the draft and leads back to the message field', async f => {
    const { page } = f
    const field = await open(f)
    const error = 'Not sent. A menu or dialog is open in this pane. Close it with Esc, then send again.'
    f.respond = q => {
      if (q.op === 'prompt.send' && !pane(f).answered) {
        pane(f).menu = { id: 'm1', view: 'v1', confirm: true, held: 'dialog' }
        void f.push(f.snapshot)
        return { error }
      }
      if (q.op === 'menu.key') {
        delete pane(f).menu
        pane(f).answered = true
        void f.push(f.snapshot)
      }
      return {}
    }
    await field.fill('Keep me')
    await button(page, 'Send').tap()
    await page.getByText(error).waitFor()
    assert.equal(await field.inputValue(), 'Keep me')
    await button(page, 'Close with Esc').tap()
    await button(page.getByRole('dialog', { name: 'Press Esc in this pane?' }), 'Press Esc').tap()
    await button(page, 'Close with Esc').waitFor({ state: 'detached' })
    assert.equal(await field.inputValue(), 'Keep me')
    await button(page, 'Send').tap()
    await page.waitForFunction(() => document.querySelector('.composer textarea').value === '')
    assert.deepEqual(writes(f).map(q => [q.op, q.key ?? q.text]), [
      ['prompt.send', 'Keep me'], ['menu.key', 'escape'], ['prompt.send', 'Keep me'],
    ])
  })

  mobile('delivery survives a new task between the last inventory and the tap', async f => {
    const { page } = f
    const field = await open(f)
    await change(f, { status: 'working', action: 'first' })
    await button(page, 'Interrupt agent').waitFor()
    await field.fill('Go on')
    // Both arrive in one batch: the tap still belongs to this conversation.
    await change(f, { status: 'working', action: 'second' })
    await button(page, 'Send').tap()
    await page.waitForFunction(() => document.querySelector('.composer textarea').value === '')
    assert.deepEqual(writes(f).map(q => [q.op, q.text]), [['prompt.send', 'Go on']])
  })

  mobile('delivery offers to finish the phone’s own text left on the PC and drops the copy', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 640 })
    const field = await open(f)
    f.respond = q => {
      if (q.op === 'prompt.send') {
        pane(f).draft = { id: 'd1', own: true }
        void f.push(f.snapshot)
        return { error: 'Enter was not sent. Your text may be in the message field on the PC. Send or clear it below, or on the PC.' }
      }
      delete pane(f).draft
      void f.push(f.snapshot)
      return { note: 'Sent to pane' }
    }
    await field.fill('Interrupted')
    await button(page, 'Send').tap()
    const bar = page.getByRole('region', { name: 'Unsent text on the PC' })
    await bar.getByText('Your last message is still unsent on the PC.').waitFor()
    await fits(page)
    await button(bar, 'Send PC draft').tap()
    await bar.waitFor({ state: 'detached' })
    await page.waitForFunction(() => document.querySelector('.composer textarea').value === '')
    assert.deepEqual(writes(f).map(q => [q.op, q.draft, q.confirmed]), [
      ['prompt.send', undefined, undefined], ['draft.send', 'd1', undefined],
    ])
  })

  for (const [name, own, reply, unconfirmed] of [
    ['sending other text from the PC', undefined, { note: 'Sent to pane' }, false],
    ['an unconfirmed send of the text on the PC', true, { error: 'Delivery uncertain. Check the conversation before retrying.' }, true],
  ]) mobile('delivery keeps the phone\u2019s own copy after ' + name, async f => {
    const { page } = f
    const field = await open(f)
    f.respond = q => {
      if (q.op === 'pane.read') return { output: 'Text from the PC' }
      pane(f).draft = q.op === 'prompt.send' ? { id: 'd1', own } : undefined
      void f.push(f.snapshot)
      return q.op === 'prompt.send' ? { error: 'Enter was not sent. Your text may be in the message field on the PC.' } : reply
    }
    await field.fill('Mine')
    await button(page, 'Send').tap()
    const bar = page.getByRole('region', { name: 'Unsent text on the PC' })
    await button(bar, 'Send PC draft').tap()
    if (!own) {
      const dialog = page.getByRole('dialog', { name: 'Send the text on the PC?' })
      await dialog.getByText('Text from the PC').waitFor()
      await button(dialog, 'Send PC draft').tap()
    }
    await bar.waitFor({ state: 'detached' })
    assert.equal(await field.inputValue(), 'Mine')
    await page.waitForFunction(shown => /Send unconfirmed/.test(document.body.innerText) === shown, unconfirmed)
  })

  mobile('delivery asks before it sends or clears text typed on the PC', async f => {
    const { page } = f
    const field = await open(f)
    await field.fill('Mine')
    const bar = page.getByRole('region', { name: 'Unsent text on the PC' })
    await change(f, { draft: { id: 'd0', list: true } })
    await button(bar, 'Clear PC draft').waitFor()
    assert.equal(await button(bar, 'Send PC draft').count(), 0)
    await change(f, { draft: { id: 'd1' } })
    f.respond = () => ({ error: 'Offline' })
    await button(bar, 'Send PC draft').tap()
    const send = page.getByRole('dialog', { name: 'Send the text on the PC?' })
    await send.getByRole('status').waitFor()
    assert.ok(await button(send, 'Send PC draft').isDisabled())
    await button(send, 'Cancel').tap()
    f.respond = q => q.op === 'pane.read' ? { output: 'Draft ' + pane(f).draft.id } : { note: 'Cleared draft' }
    await button(bar, 'Clear PC draft').tap()
    const dialog = page.getByRole('dialog', { name: 'Clear the text on the PC?' })
    await dialog.getByText('Draft d1').waitFor()
    // Other text needs another decision.
    await change(f, { draft: { id: 'd2' } })
    await dialog.waitFor({ state: 'detached' })
    await button(bar, 'Clear PC draft').tap()
    await dialog.getByText('Draft d2').waitFor()
    await button(dialog, 'Clear PC draft').tap()
    await page.getByText('Cleared draft').waitFor()
    assert.deepEqual(actions(f).map(q => [q.op, q.draft, q.confirmed]), [['draft.clear', 'd2', true]])
    assert.equal(await field.inputValue(), 'Mine')
  })

  for (const status of ['idle', 'working']) {
    mobile('delivery leaves a dialog opened before the phone connected with a confirmed Esc while ' + status, async f => {
      const { page } = f
      await page.setViewportSize({ width: 320, height: 640 })
      const field = await open(f)
      assert.ok(await field.isVisible())
      await page.getByText('A menu or question is open in this pane.').waitFor()
      await field.fill('Behind the menu')
      assert.equal(await button(page, 'Enter').count(), 0)
      await fits(page)
      await button(page, 'Show screen').tap()
      await page.getByText('12 passed').waitFor()
      await button(page, 'Close with Esc').tap()
      const dialog = page.getByRole('dialog', { name: 'Press Esc in this pane?' })
      await dialog.getByText(/decline a request or interrupt the agent/).waitFor()
      // A ticking screen or status keeps the consent, another dialog ends it.
      await change(f, { action: 'later', menu: { ...pane(f).menu, view: 'v2' } })
      assert.ok(await dialog.isVisible())
      await change(f, { menu: { ...pane(f).menu, id: 'm2' } })
      await dialog.waitFor({ state: 'detached' })
      f.respond = q => {
        if (q.op === 'menu.key') {
          delete pane(f).menu
          void f.push(f.snapshot)
        }
        return {}
      }
      await button(page, 'Close with Esc').tap()
      await button(dialog, 'Press Esc').tap()
      await page.getByText('A menu or question is open in this pane.').waitFor({ state: 'detached' })
      await button(page, 'Send').tap()
      await page.waitForFunction(() => document.querySelector('.composer textarea').value === '')
      assert.deepEqual(writes(f).map(q => [q.op, q.key ?? q.text, q.menu, q.confirmed]), [
        ['menu.key', 'escape', 'm2', true], ['prompt.send', 'Behind the menu', undefined, undefined],
      ])
    }, dialogOpen(status))
  }

  mobile('live fallback navigates Codex resume and confirms only the fresh manual view', async f => {
    const { page } = f
    await page.setViewportSize({ width: 340, height: 640 })
    await open(f)
    const menu = { id: 'm', view: 'opaque', held: 'other', confirm: true }
    await change(f, { menu, input: 'wait', anyway: { id: 'a' } })
    let index = 0
    const render = () => ['Resume a previous session', 'Type to search',
      index ? '  Work' : '› Work', index ? '› Review' : '  Review', 'enter resume   ctrl+a archive   esc exit'].join('\n')
    f.content = (_, data) => ({ ...data, output: render() })
    f.respond = q => {
      if (q.op === 'menu.key' && q.key === 'down') index++
      return { output: render(), manualView: 'fresh' + index }
    }
    await button(page, 'Show screen').tap()
    await page.getByText('› Work').waitFor()
    await fits(page)
    await button(page, 'Down').tap()
    await page.getByText('› Review').waitFor()
    await button(page, 'Enter').tap()
    const dialog = page.getByRole('dialog', { name: 'Answer prompt' })
    await button(dialog, 'Send Enter').tap()
    await button(dialog, 'Close answer controls').tap()
    assert.deepEqual(actions(f).map(q => [q.menu, q.key, q.view, q.confirmed]), [
      ['manual', 'down', 'fresh0', undefined], ['manual', 'enter', 'fresh1', true],
    ])
    await change(f, { menu: undefined, anyway: undefined, input: 'message' })
    await button(page, 'Answer with keyboard').tap()
    await button(dialog, 'Up').waitFor()
  })

  mobile('live fallback refuses a changed screen and never sends Enter without consent', async f => {
    const { page } = f
    await open(f)
    await change(f, { menu: { id: 'm', view: 'v', held: 'other', confirm: true } })
    await button(page, 'Show screen').tap()
    await page.getByText('12 passed').waitFor()
    f.respond = () => ({ output: 'A new prompt', manualView: 'new' })
    await button(page, 'Up').tap()
    await page.getByText(/Screen changed or unavailable/).waitFor()
    await button(page, 'Enter').tap()
    await button(page, 'Back to keys').waitFor()
    assert.deepEqual(actions(f), [])
  })

  mobile('transcript resolves an uncertain send without erasing a later edit', async f => {
    const { page } = f
    const field = await open(f)
    f.respond = () => ({ error: 'Delivery uncertain. Check the conversation.' })
    const messages = [{ role: 'assistant', text: 'All tests passed.', key: '2' }]
    for (const text of ['First attempt', 'Another attempt']) {
      await field.fill(text)
      await button(page, 'Send').tap()
      await page.getByText(/Send unconfirmed/).waitFor()
      if (messages.length > 1) await field.fill('New draft')
      messages.push({ role: 'user', text, key: text })
      await f.push({ id: 'content', target: 'w/p', generation: 'g1', page: { found: true, messages } })
      await page.getByText(/Send unconfirmed/).waitFor({ state: 'detached' })
      await page.getByText(/^Delivery uncertain/).waitFor({ state: 'detached' })
      await page.waitForFunction(value => document.querySelector('.composer textarea').value === value,
        messages.length === 2 ? '' : 'New draft')
    }
    assert.equal(actions(f).length, 2)
  })

  mobile('delivery navigates a trust request and confirms the current answer', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 640 })
    await open(f)
    const menu = { id: 'm1', view: 'v1', confirm: true, held: 'request' }
    await change(f, { status: 'blocked', action: 'ask', input: 'wait', menu })
    await button(page, 'Show screen').tap()
    await page.getByText('12 passed').waitFor()
    await fits(page)
    f.respond = q => q.op === 'pane.read' ? { output: 'Trust this folder? Yes / > No' } : q.key === 'down'
      ? { menu: { ...menu, view: 'v2' }, output: 'Trust this folder? Yes / > No' }
      : { output: 'Answered' }
    await button(page, 'Down').tap()
    await page.getByText('Trust this folder? Yes / > No').waitFor()
    await button(page, 'Enter').tap()
    const dialog = page.getByRole('dialog', { name: 'Send Enter?' })
    await dialog.getByText('Trust this folder? Yes / > No').waitFor()
    const redraw = Promise.withResolvers()
    const refreshing = Promise.withResolvers()
    const previous = f.respond
    f.respond = q => {
      if (q.op !== 'pane.read') return previous(q)
      refreshing.resolve()
      return redraw.promise
    }
    await change(f, { menu: { ...menu, view: 'v2' }, status: 'working', action: 'updated' })
    await page.waitForTimeout(200)
    assert.ok(await dialog.isVisible(), 'same choice survives a status update')
    await refreshing.promise
    assert.ok(await button(dialog, 'Send Enter').isEnabled(), 'ordinary refresh keeps Enter available')
    redraw.resolve({ output: 'Trust this folder? Yes / > No' })
    assert.equal(actions(f).length, 1)
    await button(dialog, 'Send Enter').tap()
    await page.getByText('Answered', { exact: true }).waitFor()
    assert.deepEqual(actions(f).map(q => [q.key, q.view, q.confirmed]), [
      ['down', 'v1', undefined], ['enter', 'v2', true],
    ])
  })

  mobile('delivery cancels Enter when another choice replaces the highlighted answer', async f => {
    const { page } = f
    await open(f)
    const menu = { id: 'm1', view: 'v1', confirm: true, held: 'request' }
    await change(f, { status: 'blocked', action: 'ask', input: 'wait', menu })
    await button(page, 'Show screen').tap()
    await page.getByText('12 passed').waitFor()
    f.respond = () => ({ output: 'Trust this folder? Yes / > No' })
    await button(page, 'Enter').tap()
    const dialog = page.getByRole('dialog', { name: 'Send Enter?' })
    await dialog.getByText('Trust this folder? Yes / > No').waitFor()
    await change(f, { menu: { ...menu, view: 'v2' } })
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(actions(f), [])
  })

  mobile('delivery declines an approval request, after a confirmation, and still queues messages', async f => {
    const { page } = f
    const field = await open(f)
    await change(f, {
      status: 'blocked', action: 'ask', input: 'wait', menu: { id: 'm1', view: 'v1', confirm: true, held: 'request' },
    })
    await page.getByText('Review the request in Live output.').waitFor()
    f.respond = q => q.op === 'prompt.send' ? { waitingForInput: true } : {}
    await field.fill('Later')
    await button(page, 'Queue').tap()
    await page.getByRole('region', { name: 'Waiting messages' }).getByText('Later').waitFor()
    await button(page, 'Show screen').tap()
    await page.getByText('12 passed').waitFor()
    await button(page, 'Enter').waitFor()
    await button(page, 'Decline').tap()
    await button(page.getByRole('dialog', { name: 'Decline this request?' }), 'Decline').tap()
    await page.waitForFunction(() => !document.querySelector('dialog'))
    assert.deepEqual(writes(f).map(q => [q.op, q.key, q.view, q.confirmed]), [
      ['prompt.send', undefined, undefined, undefined], ['menu.key', 'escape', 'v1', true],
    ])
  })

  mobile('delivery sends anyway after a look at the live screen when the PC cannot read the message field', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 640 })
    const field = await open(f)
    const first = Promise.withResolvers()
    let reply = first.promise
    f.respond = q => q.op === 'pane.read' ? reply : { note: 'Sent to pane' }
    await change(f, { menu: { id: 'm1', view: 'v1', confirm: true, held: 'other' }, anyway: { id: 'a1' } })
    await page.getByText('The PC cannot read the message field.').waitFor()
    assert.equal(await page.getByText(/menu or question is open/).count(), 0)
    const send = button(page, 'Send anyway')
    assert.ok(await send.isDisabled())
    await field.fill('Go on')
    await fits(page)
    await send.tap()
    const dialog = page.getByRole('dialog', { name: 'Send anyway?' })
    const approve = button(dialog, 'Send anyway')
    await dialog.getByText('Reading the screen…').waitFor()
    const position = await approve.boundingBox()
    const original = await approve.elementHandle()
    assert.ok(await approve.isDisabled())
    first.resolve({ error: 'Offline' })
    await dialog.getByRole('status').waitFor()
    assert.ok(await approve.isDisabled())
    reply = { output: 'first look' + '\nline'.repeat(55) }
    await dialog.getByText('first look').waitFor()
    assert.ok(await approve.isEnabled())
    const preview = dialog.locator('pre')
    await preview.evaluate(el => { el.scrollTop = 0 })
    const refresh = Promise.withResolvers()
    reply = refresh.promise
    await f.untilRequest(rows => rows.filter(q => q.op === 'pane.read').length >= 3)
    assert.equal(await preview.evaluate(el => el.scrollTop), 0)
    assert.ok(await dialog.getByText('first look').isVisible())
    assert.ok(await approve.isEnabled())
    assert.equal(await dialog.getByText('Refreshing the screen…').count(), 0)
    assert.deepEqual(await approve.boundingBox(), position)
    refresh.resolve({ error: 'Offline' })
    await dialog.getByRole('status').waitFor()
    assert.ok(await approve.isDisabled())
    assert.deepEqual(await approve.boundingBox(), position)
    assert.equal(await dialog.getByText('first look').count(), 0)
    reply = { output: 'second look' }
    await dialog.getByText('second look').waitFor()
    assert.ok(await original.evaluate(button => button.isConnected && button.closest('dialog').open))
    assert.deepEqual(await approve.boundingBox(), position)
    await fits(page)
    // A ticking screen keeps the consent, another offer ends it.
    await change(f, { status: 'working', action: 'later', menu: { ...pane(f).menu, view: 'v2' } })
    assert.ok(await dialog.isVisible())
    await change(f, { anyway: { id: 'a2' } })
    await dialog.waitFor({ state: 'detached' })
    await page.getByText('The pane changed. Review the screen before trying again.').waitFor()
    const replacement = Promise.withResolvers()
    reply = replacement.promise
    await send.tap()
    await dialog.getByText('Reading the screen…').waitFor()
    assert.ok(await approve.isDisabled())
    replacement.resolve({ output: 'replacement' })
    await approve.tap()
    await page.locator('.thread').getByLabel('Sent to pane', { exact: true }).waitFor()
    assert.equal(await field.inputValue(), '')
    assert.ok(writes(f).filter(q => q.op === 'pane.read').every(q => !q.manual && !q.anyway), 'legacy reads')
    assert.deepEqual(writes(f).filter(q => q.op !== 'pane.read').map(q => [q.op, q.text, q.anyway, q.confirmed]), [
      ['prompt.send', 'Go on', 'a2', true],
    ])
  })

  mobile('delivery keeps Send anyway under a tap across pinned reads and status updates, submitting once', async f => {
    const { page } = f
    const field = await open(f)
    await field.fill('Carry on')
    await change(f, { anyway: { id: 'a1', pinned: true } })
    let read = { generation: 'g1', output: 'First preview' }
    f.respond = q => q.op === 'pane.read' ? read : {}
    await button(page, 'Send anyway').tap()
    const dialog = page.getByRole('dialog', { name: 'Send anyway?' })
    const approve = button(dialog, 'Send anyway')
    await dialog.getByText('First preview').waitFor()
    const original = await approve.elementHandle()
    const position = await approve.boundingBox()
    read = undefined // An ordinary poll is still in flight when the user confirms.
    await page.mouse.move(position.x + position.width / 2, position.y + position.height / 2)
    await page.mouse.down()
    await change(f, { status: 'working', action: 'later', name: 'Updated title' })
    await page.getByText('Updated title', { exact: true }).waitFor()
    await f.untilRequest(rows => rows.filter(q => q.op === 'pane.read').length >= 2)
    const reads = writes(f).filter(q => q.op === 'pane.read')
    assert.ok(reads.every(q => q.anyway === 'a1' && q.manual === true && q.generation === 'g1' && !q.confirmed))
    assert.ok(await original.evaluate(button => button.isConnected && !button.disabled))
    assert.deepEqual(await approve.boundingBox(), position)
    await page.mouse.up()
    await dialog.waitFor({ state: 'detached' })
    await f.push({ id: reads.at(-1).id, generation: 'g1', output: 'Late response' })
    // The editor clears optimistically. The preceding read can still have
    // the actual send waiting for the client's next outbound frame.
    await page.locator('.thread').getByLabel('Sent to pane', { exact: true }).waitFor()
    assert.equal(await field.inputValue(), '')
    assert.deepEqual(actions(f).map(q => [q.op, q.text, q.anyway, q.confirmed]), [
      ['prompt.send', 'Carry on', 'a1', true],
    ])
    assert.equal(await dialog.count(), 0)
  })

  mobile('delivery expires an unanswered preview and refuses late, wrong-generation and withdrawn offers', async f => {
    const { page } = f
    const field = await open(f)
    await page.clock.install()
    await field.fill('Keep this')
    const offer = { id: 'a1', pinned: true }
    await change(f, { anyway: offer })
    let read = { generation: 'g1', output: 'Ready to check' }
    f.respond = q => q.op === 'pane.read' ? read : {}
    await button(page, 'Send anyway').tap()
    const dialog = page.getByRole('dialog', { name: 'Send anyway?' })
    const approve = button(dialog, 'Send anyway')
    await dialog.getByText('Ready to check').waitFor()
    const position = await approve.boundingBox()
    await page.mouse.move(position.x + position.width / 2, position.y + position.height / 2)
    await page.mouse.down()
    read = undefined
    await page.clock.fastForward(1600)
    await f.untilRequest(rows => rows.filter(q => q.op === 'pane.read').length >= 2)
    assert.ok(await approve.isEnabled())
    await page.clock.fastForward(5100)
    await dialog.getByRole('status').waitFor()
    assert.ok(await approve.isDisabled())
    await f.push({ id: writes(f).at(-1).id, generation: 'g1', output: 'Too late' })
    read = { generation: 'g2', output: 'Other session' }
    await f.untilRequest(rows => rows.filter(q => q.op === 'pane.read').length >= 3)
    assert.ok(await approve.isDisabled())
    assert.equal(await dialog.getByText(/Too late|Other session/).count(), 0)
    read = { generation: 'g1', output: 'Fresh preview' }
    await dialog.getByText('Fresh preview').waitFor()
    assert.ok(await approve.isEnabled())
    await page.mouse.up()
    assert.ok(await dialog.isVisible(), 'a press across a failed read cannot authorise the recovered preview')
    // The same ID returning immediately must not revive the first request.
    await change(f, { anyway: undefined })
    await change(f, { anyway: offer })
    await dialog.waitFor({ state: 'detached' })
    await button(page, 'Send anyway').tap()
    await dialog.getByText('Fresh preview').waitFor()
    await change(f, { menu: { id: 'm', view: 'v', held: 'request', confirm: true } })
    await dialog.waitFor({ state: 'detached' })
    await page.waitForFunction(() => document.activeElement === document.querySelector('.session-toggle'))
    assert.equal(await button(page, 'Send anyway').count(), 0)
    assert.deepEqual(actions(f), [])
    assert.equal(await field.inputValue(), 'Keep this')
  })

  mobile('delivery stops a Send anyway upload when the offer changes and comes back', async f => {
    const { page } = f
    const field = await open(f)
    const offer = { id: 'a1', pinned: true }
    await change(f, { files: true, anyway: offer })
    await field.fill('Keep the file')
    await button(page, 'Attachments and references').tap()
    const choosing = page.waitForEvent('filechooser')
    await button(page, 'Choose files').tap()
    await (await choosing).setFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('local') })
    await button(page, 'Remove notes.txt').waitFor()
    f.respond = q => q.op === 'pane.read' ? { generation: 'g1', output: 'Checked screen' } : undefined
    await button(page, 'Send anyway').tap()
    const dialog = page.getByRole('dialog', { name: 'Send anyway?' })
    await dialog.getByText('Checked screen').waitFor()
    await button(dialog, 'Send anyway').tap()
    await f.untilRequest(rows => rows.some(q => q.op === 'attachment.upload'))
    await change(f, { anyway: { id: 'a2', pinned: true } })
    await change(f, { anyway: offer })
    await f.push({ id: actions(f)[0].id, handle: 'file' })
    await page.getByText('Not sent. The input changed. Review the attachments and send again.').waitFor()
    assert.deepEqual(actions(f).map(q => q.op), ['attachment.upload'])
    assert.equal(await field.inputValue(), 'Keep the file')
    await button(page, 'Remove notes.txt').waitFor()
  })

  mobile('delivery only presses Enter for its own text and then drops the copy', async f => {
    const { page } = f
    const field = await open(f)
    f.respond = q => {
      if (q.op === 'pane.read') return { generation: 'g1', output: 'Mine' }
      pane(f).anyway = q.op === 'prompt.send' ? { id: 'a1', own: true, pinned: true } : undefined
      void f.push(f.snapshot)
      return q.op === 'prompt.send' ? { error: 'Enter was not sent. The PC cannot read the message field.' } : { note: 'Sent to pane' }
    }
    await field.fill('Mine')
    await button(page, 'Send').tap()
    await button(page, 'Press Enter anyway').tap()
    const dialog = page.getByRole('dialog', { name: 'Press Enter anyway?' })
    await dialog.getByText(/already pasted, so this only presses Enter/).waitFor()
    await dialog.getByText('Mine', { exact: true }).waitFor()
    await button(dialog, 'Press Enter').evaluate(el => { el.click(); el.click() })
    assert.ok(writes(f).some(q => q.op === 'pane.read' && q.anyway === 'a1' && q.manual))
    await page.waitForFunction(() => document.querySelector('.composer textarea').value === '')
    assert.deepEqual(writes(f).filter(q => q.op !== 'pane.read').map(q => [q.op, q.text, q.anyway, q.confirmed]), [
      ['prompt.send', 'Mine', undefined, undefined], ['draft.send', undefined, 'a1', true],
    ])
  })

  mobile('delivery offers to send anyway after a refusal, without a status and for a waiting message', async f => {
    const { page } = f
    const field = await open(f)
    f.respond = q => q.op === 'pane.read' ? { output: 'x' } : q.anyway ? {} : { waitingForInput: true }
    await change(f, { status: 'blocked', action: 'ask', input: 'wait' })
    await field.fill('First')
    await button(page, 'Queue').tap()
    await page.getByRole('region', { name: 'Waiting messages' }).getByText('First').waitFor()
    await change(f, { anyway: { id: 'a1' } })
    await button(page, 'Send anyway').tap()
    await button(page.getByRole('dialog'), 'Send anyway').tap()
    await page.getByRole('region', { name: 'Waiting messages' }).waitFor({ state: 'detached' })
    await change(f, { status: 'unknown', action: undefined, input: undefined, anyway: { id: 'a2' } })
    await field.fill('Second')
    assert.ok(await button(page, 'Send').isDisabled())
    await button(page, 'Send anyway').tap()
    await button(page.getByRole('dialog'), 'Send anyway').tap()
    await page.waitForFunction(() => document.querySelector('.composer textarea').value === '')
    await change(f, { status: 'idle', anyway: { id: 'a3', refused: true } })
    await page.getByText('Check the conversation before retrying.').waitFor()
    // A menu that Esc did not change gives the message field back.
    await change(f, { menu: { id: 'm1', view: 'v1' } })
    assert.ok(await field.isVisible())
    assert.deepEqual(writes(f).filter(q => q.op !== 'pane.read').map(q => [q.text, q.anyway]), [
      ['First', undefined], ['First', 'a1'], ['Second', 'a2'],
    ])
  })
}
