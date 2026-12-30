import assert from 'node:assert/strict'
import { history } from './mobile-fixture.mjs'

async function open(page) {
  await page.getByText('Remote access', { exact: true }).click()
  await page.getByText('All tests passed.').waitFor()
  return page.getByLabel('Message codex')
}

async function changeInDirectory(f, agent) {
  Object.assign(f.snapshot.workspaces[0].panes[1], { agent, status: 'working', action: 'task' })
  await f.push(f.snapshot)
  await f.page.locator('button.row').filter({ hasText: 'Remote access' }).getByText('Working').waitFor()
}

const send = (page) => page.locator('.composer').getByRole('button', { name: /^(Send|Queue|Retry)$/ })
const empty = (page) => page.waitForFunction(() => document.querySelector('.composer textarea')?.value === '')
const writes = (f) => f.requests.filter((q) => q.op !== 'watch')
const queue = (page) => page.getByRole('region', { name: 'Waiting messages' })
const cancel = (page) => page.getByRole('button', { name: 'Cancel waiting message' })
const menu = { status: 'blocked', action: 'choice', input: 'wait' }
const change = async (f, update) => {
  const pane = f.snapshot.workspaces[0].panes[1]
  Object.assign(pane, { question: undefined, input: undefined, action: undefined }, update)
  await f.push(f.snapshot)
  await f.page.locator('.session-bar [data-state="' + pane.status + '"]').waitFor()
}

async function submit(page, field, text) {
  await field.fill(text)
  await send(page).tap()
  await empty(page)
  await page.waitForFunction(() => !document.querySelector('.composer textarea').readOnly)
}

async function hold(f, question) {
  const field = await open(f.page)
  await change(f, { ...menu, question })
  f.respond = (q) => q.action === 'choice' ? { waitingForInput: true } : {}
  await submit(f.page, field, 'First message')
  await queue(f.page).getByText('First message').waitFor()
  return field
}

export function registerInput(mobile) {
  mobile('question form negotiates pending chat and keeps optional notes with the chosen answer', async f => {
    const { page } = f
    await page.getByText('Other pane', { exact: true }).click()
    await page.getByRole('button', { name: 'Back to chat' }).tap()
    await f.untilRequest(rows => rows.some(q => q.op === 'watch' && q.paneId === 'other' && q.text === 'live' && q.forms))
    Object.assign(f.snapshot.workspaces[0].panes[0], { ...menu, questionForm: {
      token: 'ask', mode: 'single', question: 'Choose a route', notes: true, other: true,
      options: [{ id: 'one', label: 'Express' }, { id: 'two', label: 'Scenic' }],
    } })
    await f.push(f.snapshot)
    await page.getByRole('radio', { name: 'Express' }).check()
    await page.getByLabel('Optional notes').fill('Arrive early')
    await page.getByRole('radio', { name: 'Scenic' }).check()
    assert.equal(await page.getByLabel('Optional notes').inputValue(), '')
    await page.getByRole('radio', { name: 'Write another answer' }).check()
    assert.equal(await page.getByLabel('Your answer').inputValue(), '')
    await page.getByLabel('Your answer').fill('Walk')
    await page.getByRole('radio', { name: 'Express' }).check()
    assert.equal(await page.getByLabel('Optional notes').inputValue(), 'Arrive early')
    await page.getByRole('button', { name: 'Send answer', exact: true }).tap()
    await f.untilRequest(rows => rows.some(q => q.op === 'question.submit'))
    assert.deepEqual(writes(f).map(q => q.answer), [{ ids: ['one'], text: 'Arrive early' }])
  })

  mobile('question form validates custom answers against the live Codex pane before sending', async f => {
    const { page } = f
    await open(page)
    await change(f, { ...menu, questionForm: {
      mode: 'single', token: 'side', other: true, page: 1, total: 4, answerArea: { columns: 34, rows: 8 },
      question: 'Which films qualify?', options: [{ id: '1', label: 'All winners' }],
    } })
    await page.getByRole('radio', { name: 'Write another answer' }).check()
    const field = page.getByLabel('Your answer')
    const sendAnswer = page.getByRole('button', { name: 'Send answer' })
    await field.fill('x'.repeat(273))
    await page.getByText(/Shorten this answer/).waitFor()
    assert.ok(await sendAnswer.isDisabled())
    assert.equal(await field.inputValue(), 'x'.repeat(273))
    await field.fill(Array(9).fill('a'.repeat(20)).join(' '))
    assert.ok(await sendAnswer.isDisabled())
    const text = 'Compare acting and craft awards before selecting the films. '.repeat(3).trim()
    await field.fill(text)
    await sendAnswer.tap()
    await f.untilRequest(rows => rows.some(q => q.op === 'question.submit'))
    assert.deepEqual(f.requests.find(q => q.op === 'question.submit').answer, { ids: [], text })
  })

  mobile('question form submits Claude tabs once and keeps draft and local queue separate', async f => {
    const { page } = f
    await changeInDirectory(f, 'claude-code')
    await open(page)
    await page.setViewportSize({ width: 340, height: 600 })
    const field = page.getByLabel('Message claude-code')
    await field.fill('Save for chat')
    const button = name => page.getByRole('button', { name, exact: true })
    const form = {
      token: 'first', mode: 'single', page: 1, total: 2, question: 'Where to save?',
      options: [{ id: 'a', label: 'Project' }, { id: 'b', label: 'Downloads', description: 'Keep a local copy' }],
    }
    await change(f, { ...menu, input: 'answer', question: 'legacy screen', questionForm: form })
    await page.getByText('Where to save?').waitFor()
    assert.ok(f.requests.some(q => q.op === 'watch' && q.text === 'chat' && q.forms === true))
    assert.ok(await button('Confirm highlighted answer').isHidden())
    assert.ok(await button('Send answer').isDisabled())
    assert.ok(await field.evaluate(el => document.activeElement === el))
    await button('Wait for chat').tap()
    await queue(page).getByText('Save for chat').waitFor()
    await field.fill('Untouched draft')
    await page.getByText('Keep a local copy').tap()
    assert.equal(writes(f).length, 0)
    await button('Send answer').tap()
    await f.untilRequest(rows => rows.some(q => q.op === 'question.submit'))
    await page.waitForFunction(() => document.querySelector('.question-form button.primary')?.disabled)
    await change(f, { ...menu, questionForm: { ...form, token: 'second', mode: 'multiple', page: 2,
      question: 'What to include?', all: true, options: [
        { id: 'x', label: 'Summary', checked: true }, { id: 'y', label: 'Charts' }, { id: 'z', label: 'Source' },
      ] } })
    await page.getByText('Question 2 of 2').waitFor()
    assert.ok(await page.getByRole('checkbox', { name: 'Summary' }).isChecked())
    const size = page.viewportSize()
    await page.setViewportSize({ width: 340, height: 496 })
    await page.waitForFunction(() => document.documentElement.style.getPropertyValue('--height') === '496px')
    await page.getByRole('checkbox', { name: 'Summary' }).focus()
    await page.keyboard.press('Tab')
    const focusFits = () => page.waitForFunction(() => {
      const field = document.activeElement
      const panel = field.closest('.question-scroll')
      if (!panel || !field.matches('input:focus-visible')) return false
      const box = field.getBoundingClientRect()
      const bounds = panel.getBoundingClientRect()
      return box.bottom + 5 <= bounds.bottom && box.top - 5 >= bounds.top
    })
    await focusFits()
    await page.setViewportSize({ width: 340, height: 440 })
    await page.waitForFunction(() => document.documentElement.style.getPropertyValue('--height') === '440px')
    await focusFits()
    await page.setViewportSize(size)
    await page.getByText('Summary', { exact: true }).tap()
    await page.getByText('Charts', { exact: true }).tap()
    await page.getByRole('checkbox', { name: 'Source' }).press('Space')
    await button('Send all').tap()
    await f.untilRequest(rows => rows.filter(q => q.op === 'question.submit').length === 2)
    assert.deepEqual(writes(f).map(q => [q.op, q.formToken, q.answer, q.confirmed]), [
      ['question.submit', 'first', { ids: ['b'] }, true],
      ['question.submit', 'second', { ids: ['y', 'z'] }, true],
    ])
    await change(f, { status: 'idle', questionForm: undefined })
    await f.untilRequest(rows => rows.some(q => q.op === 'prompt.send'))
    assert.equal(writes(f)[2].text, 'Save for chat')
    assert.equal(await field.inputValue(), 'Untouched draft')
  })

  mobile('question form opens Codex from ordinary chat and discards stale selections', async f => {
    const { page } = f
    const field = await open(page)
    const button = name => page.getByRole('button', { name, exact: true })
    await change(f, { ...menu, input: 'message', questionForm: {
      mode: 'opener', token: 'open', question: 'Question available', options: [],
    } })
    await button('Open question').waitFor()
    await page.setViewportSize({ width: 320, height: 640 })
    assert.equal(await field.getAttribute('placeholder'), 'Message')
    assert.ok(await button('Interrupt agent').isEnabled())
    await submit(page, field, 'Ordinary message')
    await button('Open question').tap()
    await f.untilRequest(rows => rows.some(q => q.op === 'question.open'))
    const form = { mode: 'single', token: 'one', question: 'Where?', options: [
      { id: 'local', label: 'Local' }, { id: 'cloud', label: 'Cloud' },
    ] }
    await change(f, { ...menu, questionForm: form })
    await page.getByRole('radio', { name: 'Local' }).check()
    await change(f, { ...menu, questionForm: { ...form, token: 'two', question: 'Where next?' } })
    await page.getByText('Where next?').waitFor()
    assert.ok(await button('Send answer').isDisabled())
    await page.getByRole('radio', { name: 'Cloud' }).check()
    f.respond = () => ({ error: 'Check the current screen.', delivery: 'unknown' })
    await button('Send answer').tap()
    await page.getByText('Check the current screen.').waitFor()
    assert.ok(await button('Send answer').isDisabled())
    assert.deepEqual(writes(f).map(q => [q.op, q.formToken, q.answer]), [
      ['prompt.send', undefined, undefined], ['question.open', 'open', undefined],
      ['question.submit', 'two', { ids: ['cloud'] }],
    ])
    await button('Show screen').tap()
    await page.getByText('12 passed').waitFor()
    assert.equal(f.requests.filter(q => q.op === 'watch').at(-1).forms, undefined)
  })

  mobile('quoted reply retains the same text through queue and release', async f => {
    const field = await open(f.page)
    await f.page.getByRole('button',{name:'Reply to this message'}).tap()
    await change(f, menu)
    f.respond = () => ({ waitingForInput: true })
    await submit(f.page, field, 'Which tests?')
    await queue(f.page).waitFor()
    f.respond = () => ({note:'Reply released'})
    await change(f, {status:'idle'})
    await f.page.getByText('Reply released').waitFor()
    const prompts = writes(f).filter(q=>q.op==='prompt.send')
    assert.equal(prompts.length,2)
    assert.equal(prompts[0].text,prompts[1].text)
    assert.match(prompts[1].text,/All tests passed.*Which tests\?/s)
  })
  mobile('chat header stays compact when a question arrives during compact editing', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 424 })
    const field = await open(page)
    await field.fill('Keep this draft')
    await field.evaluate(el => el.setSelectionRange(2, 5))
    Object.assign(f.snapshot.workspaces[0].panes[1], { ...menu, question: 'Choose a plan?' })
    await f.push(f.snapshot)
    await page.getByText('Choose a plan?').waitFor()
    const show = page.getByRole('button', { name: 'Show session controls' })
    assert.ok(await show.isVisible())
    assert.equal(await show.getAttribute('aria-expanded'), 'false')
    assert.ok(await page.locator('.connection-header').isHidden())
    assert.ok(await page.locator('.session-controls').isHidden())
    assert.deepEqual(await field.evaluate(el =>
      [document.activeElement === el, el.value, el.selectionStart, el.selectionEnd]), [true, 'Keep this draft', 2, 5])
    await show.tap()
    await page.getByRole('button', { name: 'Live output' }).click({ trial: true })
    assert.ok(await page.locator('.connection-header').isVisible())
  })


  for (const agent of ['codex', 'claude-code']) {
    mobile('blocked composer keeps focus and sends typed replies immediately in Chat and Live for ' + agent, async (f) => {
      const { page } = f
      await changeInDirectory(f, agent)
      await open(page)
      const field = page.getByLabel('Message ' + agent)
      await field.fill('My reply')
      await field.evaluate((el) => el.setSelectionRange(3, 5))
      await change(f, { status: 'blocked', action: 'ask', input: 'answer', question: 'Choose a plan?' })
      await page.getByText('Choose a plan?').waitFor()
      assert.deepEqual(await field.evaluate((el) =>
        [el === document.activeElement, el.value, el.selectionStart, el.selectionEnd]), [true, 'My reply', 3, 5])
      await send(page).tap()
      await empty(page)
      await page.getByRole('button', { name: 'Show session controls' }).tap()
      await page.getByRole('button', { name: 'Live output' }).tap()
      await page.getByText('12 passed').waitFor()
      await change(f, { status: 'blocked', action: 'chat', input: 'message' })
      await page.getByText('Choose a plan?').waitFor({ state: 'detached' })
      await field.fill('My follow-up')
      await send(page).tap()
      await empty(page)
      assert.equal(await page.getByRole('dialog').count(), 0)
      assert.deepEqual(writes(f).map(({ op, workspaceId, paneId, generation, action, text }) =>
        [op, workspaceId, paneId, generation, action, text]), [
        ['prompt.send', 'w', 'p', 'g1', 'ask', 'My reply'],
        ['prompt.send', 'w', 'p', 'g1', 'chat', 'My follow-up'],
      ])
    })
  }

  mobile('blocked composer sends to an older PC without assuming a successful delivery', async (f) => {
    const { page } = f
    const field = await open(page)
    await field.fill('Keep this')
    await change(f, { status: 'blocked' })
    assert.ok(await send(page).isEnabled())
    f.respond = () => ({ error: 'Action unavailable. Check your PC.' })
    await send(page).tap()
    await page.getByText(/Send unconfirmed/).waitFor()
    await change(f, { status: 'idle' })
    assert.equal(await field.inputValue(), 'Keep this')
    assert.deepEqual(writes(f).map(({ op, text, action }) => [op, text, action]), [['prompt.send', 'Keep this', undefined]])
  })

  mobile('blocked composer shows the PC rejection, keeps the draft and never queues an error', async (f) => {
    const { page } = f
    const field = await open(page)
    await change(f, menu)
    const error = 'Finish the existing draft on your PC before sending.'
    f.respond = () => ({ error, waitingForInput: true })
    await field.fill('Save this text')
    await send(page).tap()
    await page.getByText(error, { exact: true }).waitFor()
    assert.equal(await queue(page).count(), 0)
    await change(f, { status: 'working', action: 'later' })
    assert.equal(await field.inputValue(), 'Save this text')
    assert.equal(writes(f).length, 1)
  })

  mobile('blocked composer ignores a delayed no-write response from a previous connection', async (f) => {
    const { page } = f
    const field = await open(page)
    await change(f, menu)
    const requested = Promise.withResolvers()
    f.respond = (q) => requested.resolve(q)
    await field.fill('Interrupted')
    await send(page).tap()
    const q = await requested.promise
    f.disconnect()
    await page.getByText(/Connecting to PC/).waitFor()
    await page.getByText('All tests passed.').waitFor()
    await f.push({ id: q.id, waitingForInput: true })
    await change(f, { status: 'working', action: 'other' })
    assert.equal(await queue(page).count(), 0)
    assert.equal(await field.inputValue(), 'Interrupted')
    assert.ok(await page.getByText(/Send unconfirmed/).isVisible())
    assert.equal(writes(f).length, 1)
  })

  mobile('waiting composer keeps each message cancellable and never answers a later question', async (f) => {
    const { page } = f
    const field = await hold(f)
    await submit(page, field, 'Cancel this one')
    await submit(page, field, 'Last message')
    assert.equal(await cancel(page).count(), 3)
    await cancel(page).nth(1).tap()
    assert.equal(await field.inputValue(), 'Cancel this one')
    await change(f, { status: 'blocked', action: 'reply', input: 'answer', question: 'Choose a different plan?' })
    await page.getByText('Choose a different plan?').waitFor()
    await page.getByRole('button', { name: 'Show session controls' }).tap()
    await page.getByRole('button', { name: 'Live output' }).tap()
    await page.getByText('12 passed').waitFor()
    assert.equal(await cancel(page).count(), 2)
    assert.equal(writes(f).length, 3)
    const release = Promise.withResolvers()
    f.respond = (q) => release.resolve(q)
    await change(f, { status: 'working', action: 'fresh-task' })
    const first = await release.promise
    await field.fill('Edited while sending')
    await change(f, { status: 'blocked', input: 'message', action: 'ordinary' })
    await page.getByText('Send a message', { exact: true }).waitFor()
    assert.equal(writes(f).length, 4)
    f.respond = () => ({})
    await f.push({ id: first.id })
    await queue(page).getByText('Waiting for chat', { exact: true }).waitFor()
    assert.equal(writes(f).length, 4)
    await change(f, { status: 'idle' })
    await queue(page).waitFor({ state: 'detached' })
    assert.equal(await field.inputValue(), 'Edited while sending')
    assert.deepEqual(writes(f).map(({ op, action, text }) => [op, action, text]), [
      ['prompt.send', 'choice', 'First message'], ['prompt.send', 'choice', 'Cancel this one'],
      ['prompt.send', 'choice', 'Last message'], ['prompt.send', 'fresh-task', 'First message'],
      ['prompt.send', undefined, 'Last message'],
    ])
    assert.equal(await page.getByRole('dialog').count(), 0)
  })

  mobile('waiting composer releases to idle once even when the reply arrives after the new inventory', async (f) => {
    const { page } = f
    const field = await open(page)
    await change(f, menu)
    const requested = Promise.withResolvers()
    f.respond = (q) => requested.resolve(q)
    await field.fill('Delayed')
    await send(page).tap()
    const q = await requested.promise
    await change(f, { status: 'idle' })
    assert.equal(await queue(page).count(), 0)
    assert.equal(await field.inputValue(), '')
    await page.locator('.thread .user').filter({ hasText: 'Delayed' }).getByLabel('Sending', { exact: true }).waitFor()
    f.respond = () => ({ note: 'Delivered to idle' })
    await f.push({ id: q.id, waitingForInput: true })
    await page.getByText('Delivered to idle').waitFor()
    await change(f, { status: 'working', action: 'later' })
    assert.deepEqual(writes(f).map(({ action, text }) => [action, text]), [
      ['choice', 'Delayed'], [undefined, 'Delayed'],
    ])
    assert.equal(await queue(page).count(), 0)
  })

  mobile('answer confirmation displays the exact question and disarms when only the selection changes', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 480 })
    await open(page)
    const question = 'Apply changes?\n❯ 1. Yes\n  2. No'
    const replacement = 'Apply changes?\n  1. Yes\n❯ 2. No'
    await change(f, { ...menu, question })
    await page.getByLabel('Current question').locator('.question-selected').waitFor()
    const answer = page.getByRole('button', { name: 'Confirm highlighted answer' })
    const dialog = page.getByRole('dialog', { name: 'Submit highlighted answer?' })
    await answer.tap()
    assert.equal(await dialog.locator('pre').textContent(), question)
    assert.equal(await dialog.locator('.question-selected').textContent(), '❯ 1. Yes')
    await change(f, { ...menu, question: replacement })
    await dialog.waitFor({ state: 'detached' })
    assert.equal(writes(f).length, 0)
    await answer.tap()
    assert.equal(await dialog.locator('pre').textContent(), replacement)
    assert.equal(await dialog.locator('.question-selected').textContent(), '❯ 2. No')
    f.respond = () => ({ note: 'Answered' })
    await dialog.getByRole('button', { name: 'Submit answer' }).tap()
    await page.getByText('Answered', { exact: true }).waitFor()
    assert.deepEqual(writes(f).map(q => [q.op, q.text]), [['agent.answer', replacement]])
  })

  mobile('manual answer keeps queued chat separate until the dialog closes and the PC finishes the key', async f => {
    const { page } = f
    const field = await hold(f)
    await field.fill('Keep editing')
    const key = Promise.withResolvers()
    f.respond = q => {
      if (q.op === 'pane.read') return { output: 'Choose an option', manualView: 'v1' }
      if (q.op === 'menu.key') return key.resolve(q)
      return {}
    }
    await page.getByRole('button', { name: 'More session actions' }).tap()
    await page.getByRole('button', { name: 'Answer', exact: true }).tap()
    const dialog = page.getByRole('dialog', { name: 'Answer prompt' })
    await dialog.getByRole('button', { name: 'Enter' }).tap()
    // Neither inventory changes nor closing during a write may release a
    // queued message into the same prompt as the key.
    await change(f, { status: 'idle' })
    await dialog.getByRole('button', { name: 'Send Enter' }).tap()
    const sent = await key.promise
    await dialog.getByRole('button', { name: 'Close answer controls' }).tap()
    await dialog.waitFor({ state: 'detached' })
    assert.equal(writes(f).filter(q => q.op === 'prompt.send').length, 1)
    await f.push({ id: sent.id, output: 'Ready' })
    await queue(page).waitFor({ state: 'detached' })
    assert.equal(await field.inputValue(), 'Keep editing')
    assert.deepEqual(writes(f).filter(q => q.op !== 'pane.read').map(q => [q.op, q.text ?? q.key]), [
      ['prompt.send', 'First message'], ['menu.key', 'enter'], ['prompt.send', 'First message'],
    ])
  })

  mobile('waiting composer waits for separate answer consent and for the PC to finish that action', async (f) => {
    const { page } = f
    const question = 'Apply changes?'
    const field = await hold(f, question)
    const answer = page.getByRole('button', { name: 'Confirm highlighted answer' })
    const dialog = page.getByRole('dialog', { name: 'Submit highlighted answer?' })
    await field.fill('Keep editing')
    await answer.tap()
    await dialog.waitFor()
    await change(f, { ...menu, question, input: 'answer' })
    await dialog.waitFor({ state: 'detached' })
    assert.equal(writes(f).length, 1)
    const approved = Promise.withResolvers()
    f.respond = (q) => approved.resolve(q)
    await answer.tap()
    await dialog.getByRole('button', { name: 'Submit answer' }).tap()
    const q = await approved.promise
    await change(f, { status: 'working', action: 'current' })
    assert.equal(writes(f).length, 2)
    f.respond = () => ({})
    await f.push({ id: q.id })
    await queue(page).waitFor({ state: 'detached' })
    assert.equal(await field.inputValue(), 'Keep editing')
    assert.deepEqual(writes(f).map(({ op, action, text }) => [op, action, text]), [
      ['prompt.send', 'choice', 'First message'], ['agent.answer', 'choice', question],
      ['prompt.send', 'current', 'First message'],
    ])
  })

  mobile('waiting composer disarms a held message after a separate manual send fails', async (f) => {
    const { page } = f
    const field = await hold(f)
    await change(f, { status: 'blocked', input: 'message', action: 'ordinary' })
    await page.getByText('Send a message', { exact: true }).waitFor()
    const error = 'Delivery uncertain. Check the conversation before retrying.'
    f.respond = () => ({ error })
    await field.fill('Second message')
    await send(page).tap()
    await page.getByText(error, { exact: true }).waitFor()
    await change(f, { status: 'idle' })
    await page.getByText('Not sent · Previous message').click()
    assert.equal(await page.getByLabel('Previous message').inputValue(), 'First message')
    assert.equal(await field.inputValue(), 'Second message')
    assert.equal(await queue(page).count(), 0)
    assert.deepEqual(writes(f).map(({ action, text }) => [action, text]), [
      ['choice', 'First message'], ['ordinary', 'Second message'],
    ])
  })

  mobile('waiting composer keeps a failed release recoverable without retries or changes to the draft', async (f) => {
    const { page } = f
    const field = await hold(f)
    await field.fill('Kept draft')
    f.respond = () => ({ error: 'Check the conversation.' })
    await change(f, { status: 'working', action: 'fresh' })
    await page.getByText('Delivery unconfirmed').click()
    assert.equal(await page.getByLabel('Previous message').inputValue(), 'First message')
    await change(f, { status: 'idle' })
    assert.equal(await queue(page).count(), 0)
    assert.equal(await field.inputValue(), 'Kept draft')
    assert.equal(writes(f).length, 2)
  })

  for (const reason of ['disconnect', 'navigation', 'replacement']) {
    mobile('waiting composer stops delivery on ' + reason + ' and preserves a copy', async (f) => {
      const { page } = f
      await hold(f)
      const pane = f.snapshot.workspaces[0].panes[1]
      if (reason === 'disconnect') {
        f.disconnect(4001)
        await page.getByText(/Connecting to PC/).waitFor()
        Object.assign(pane, { status: 'idle', input: undefined, action: undefined })
        await page.getByText('All tests passed.').waitFor()
      } else if (reason === 'navigation') {
        await page.getByRole('button', { name: 'Show session controls' }).tap()
        await page.getByRole('button', { name: 'Back to workspaces' }).tap()
        Object.assign(pane, { status: 'idle', input: undefined, action: undefined })
        await f.push(f.snapshot)
        await open(page)
      } else {
        await change(f, { status: 'idle', generation: 'replaced' })
        await page.getByText(/Session changed/).waitFor()
      }
      await page.getByText('Not sent · Previous message').click()
      assert.equal(await page.getByLabel('Previous message').inputValue(), 'First message')
      await change(f, { status: 'working', action: 'fresh' })
      assert.equal(await queue(page).count(), 0)
      assert.equal(writes(f).length, 1)
    })
  }

  mobile('waiting composer stays disarmed through a wide recent-session preview and return', async (f) => {
    const { page } = f
    await page.setViewportSize({ width: 1100, height: 740 })
    const field = await hold(f)
    await field.fill('Newer draft')
    const recent = page.getByRole('button', { name: /^Recent sessions for / })
    const back = page.getByRole('button', { name: 'Back to workspaces' })
    const prompts = () => f.requests.filter((q) => q.op === 'prompt.send')
    // The wide rail must not bypass the navigation that disarms waiting sends.
    await page.locator('.workspace-rail').waitFor()
    await page.getByRole('button', { name: 'Show session controls' }).tap()
    assert.equal(await recent.count(), 0)
    await back.click()
    f.respond = (q) => {
      if (q.op === 'session.list')
        return { recent: [{ id: 'preview', name: 'Archived chat', agent: 'codex', updatedAtMs: 42 }] }
      if (q.op === 'thread.get') return q.before ? history('First entry', q.before) : history('Last entry', '2', '1')
      return {}
    }
    await recent.click()
    await page.getByText('Archived chat', { exact: true }).click()
    await page.getByText('Last entry').waitFor()
    Object.assign(f.snapshot.workspaces[0].panes[1], { status: 'idle', input: undefined, action: undefined })
    await f.push(f.snapshot)
    // This later response crosses the same ordered connection as the inventory.
    await page.getByRole('button', { name: 'Earlier messages' }).click()
    await page.getByText('First entry').waitFor()
    assert.equal(prompts().length, 1)

    await page.getByRole('button', { name: 'Back to recent sessions' }).click()
    await back.click()
    await open(page)
    await page.getByText('Not sent · Previous message').click()
    assert.equal(await page.getByLabel('Previous message').inputValue(), 'First message')
    assert.equal(await field.inputValue(), 'Newer draft')
    assert.equal(await queue(page).count(), 0)
    assert.deepEqual(prompts().map((q) => [q.action, q.text]), [['choice', 'First message']])
  })

  mobile('waiting composer keeps the editor, transcript and long question accessible above a keyboard', async (f) => {
    const { page } = f
    // Use a complete conversation. Resizing can bring the history cursor
    // into range, but this case checks the keyboard and queued send.
    f.content = (_, data) => ({ ...data, page: { ...data.page, older: undefined } })
    const field = await hold(f, 'Which option?\n' + 'Long question '.repeat(200))
    await field.fill('A new line\n'.repeat(30))
    const question = page.getByLabel('Current question')
    const answer = page.getByRole('button', { name: 'Confirm highlighted answer' })
    for (const height of [844, 424, 304]) {
      await page.setViewportSize({ width: height === 844 ? 390 : 320, height })
      await page.waitForFunction(h =>
        document.documentElement.style.getPropertyValue('--height') === h + 'px' &&
        Math.abs(document.querySelector('.composer').getBoundingClientRect().bottom - h) <= 1, height)
      if (height <= 424) {
        await page.getByRole('button', { name: 'Show session controls' }).waitFor()
        assert.ok(await page.locator('.connection-header').isHidden())
        assert.ok(await field.evaluate(el => document.activeElement === el))
      }
      for (const control of [field, send(page), cancel(page), answer]) {
        // Read CSS dimensions directly. Firefox's Playwright boundingBox can
        // subtract fractional coordinates and report a 44px button as 43.99999.
        const box = await control.evaluate(el => el.getBoundingClientRect().toJSON())
        assert.ok(box.width >= 44 && box.height >= 44 && box.y >= 0 && box.y + box.height <= height + 1,
          JSON.stringify({ height, box }))
        assert.ok(await control.evaluate((el) => {
          const r = el.getBoundingClientRect()
          return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
        }), JSON.stringify({ height, box }))
      }
      assert.ok(await question.evaluate((el) => {
        el.scrollTop = 100
        return el.scrollTop > 0 && el.clientHeight >= 24
      }))
      assert.ok(await page.locator('.thread').evaluate((el) => el.clientHeight >= 44))
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    }
    await page.getByRole('button', { name: 'Show session controls' }).tap()
    await page.getByRole('button', { name: 'Live output' }).click({ trial: true })
    await page.getByRole('button', { name: 'Hide session controls' }).tap()
    await answer.click({ trial: true })
    assert.deepEqual(writes(f).map(({ op, action, text }) => [op, action, text]), [
      ['prompt.send', 'choice', 'First message'],
    ])
  })
}
