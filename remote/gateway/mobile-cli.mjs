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
  for (const [agent, width] of [['codex', 1000], ['claude-code', 390]]) {
    const fresh = options(agent)
    pane(fresh).history = false
    mobile('fresh model picker returns to Chat before transcript creation on ' + agent, async f => {
      const { page } = f
      await page.setViewportSize({ width, height: 760 })
      f.respond = q => {
        if (q.op === 'slash.send') {
          pane(f).menu = { id: 'm', view: 'v' }
          void f.push(f.snapshot)
        }
        return q.op === 'command.list' ? { catalog } : {}
      }
      await page.getByText('Remote access', { exact: true }).tap()
      await button(page, 'Back to chat').tap()
      const empty = page.getByText(/Chat history is not available yet/)
      await empty.waitFor()
      await button(page, 'More session actions').tap()
      await page.locator('.model-button').tap()
      await button(page, agent === 'codex' ? 'Choose model and effort in the CLI' : 'Open the CLI’s model menu').tap()
      await button(page, 'Down').waitFor()
      await page.getByText('12 passed').waitFor()
      await button(page, 'Back to chat').waitFor()
      delete pane(f).menu
      await f.push(f.snapshot)
      await button(page, 'More session actions').tap()
      await button(page, 'Chat').tap()
      await empty.waitFor()
      assert.deepEqual(sent(f, 'slash.send').map(q => q.text), ['/model'])
      assert.ok(!sent(f, 'watch').some(q => q.text === 'chat'))
      pane(f).history = true
      await f.push(f.snapshot)
      await page.getByText('All tests passed.').waitFor()
    }, fresh)
  }

  mobile('Claude login code accepts phone paste and Android keyboard composition in the focused field', async f => {
    const { page } = f
    f.respond = () => ({ output: 'Paste code here if prompted', manualView: 'entry', codeEntry: true })
    await open(f)
    const draft = page.locator('.composer textarea')
    await draft.fill('Keep this message')
    await page.getByRole('button', { name: 'More session actions' }).tap()
    await button(page, 'Answer').tap()
    const dialog = page.getByRole('dialog', { name: 'Answer prompt' })
    const code = dialog.getByLabel('Claude login code')
    const send = button(dialog, 'Send code')
    await code.tap()
    await page.setViewportSize({ width: 390, height: 330 })
    const token = 'native-test#state'
    // Keep the host clipboard untouched. An isolated paste event has no
    // default action, so have the browser commit the text if it was allowed.
    const allowed = await code.evaluate((el, text) => {
      if (el !== document.activeElement) return false
      const data = new DataTransfer()
      data.setData('text/plain', text)
      const event = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', { value: data })
      return el.dispatchEvent(event)
    }, token)
    assert.ok(allowed)
    await page.keyboard.insertText(token)
    assert.equal(await code.inputValue(), token)
    assert.ok(await code.evaluate(el => getComputedStyle(el).getPropertyValue('-webkit-text-security') === 'disc' ||
      getComputedStyle(el).color === 'rgba(0, 0, 0, 0)' && !!el.parentElement.querySelector('.code-mask')?.getClientRects().length))
    assert.ok(await send.isEnabled())
    assert.equal(await code.evaluate(el => ['copy', 'cut', 'drop'].every(type =>
      !el.dispatchEvent(new Event(type, { bubbles: true, cancelable: true })))), true)
    await code.fill('')
    if (page.context().browser().browserType().name() === 'chromium') {
      const session = await page.context().newCDPSession(page)
      try {
        await session.send('Input.imeSetComposition', { text: 'test', selectionStart: 4, selectionEnd: 4 })
        await session.send('Input.insertText', { text: 'committed#state' })
      } finally {
        await session.detach()
      }
      assert.equal(await code.inputValue(), 'committed#state')
      assert.ok(await send.isEnabled())
    }
    // Some mobile keyboards write the value first and emit only input,
    // bypassing React's change tracker and any clipboard event entirely.
    await code.fill('')
    await code.evaluate(el => {
      el.value = 'keyboard#state'
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }))
    })
    assert.ok(await send.isEnabled())
    assert.ok(await code.evaluate(el => document.activeElement === el))
    assert.equal(await draft.inputValue(), 'Keep this message')
    assert.equal(sent(f, 'prompt.send').length + sent(f, 'menu.key').length, 0)
    await send.tap()
    await dialog.getByLabel('Claude login code').waitFor()
    assert.deepEqual(sent(f, 'menu.key').map(q => [q.view, q.text]), [['entry', 'keyboard#state']])
  }, options())

  mobile('Claude login code and manual answer keys stay usable through slow polls of the same view', async f => {
    const { page } = f
    const first = { output: 'Paste code here if prompted', manualView: 'entry', codeEntry: true }
    const poll = Promise.withResolvers()
    const next = Promise.withResolvers()
    let reads = 0
    f.respond = q => {
      if (q.op !== 'pane.read') return first
      reads++
      if (reads === 2) { poll.resolve(q.id); return }
      if (reads === 3) { next.resolve(q.id); return }
      return first
    }
    await open(f)
    await page.getByRole('button', { name: 'More session actions' }).tap()
    await button(page, 'Answer').tap()
    const dialog = page.getByRole('dialog', { name: 'Answer prompt' })
    const code = dialog.getByLabel('Claude login code')
    const send = button(dialog, 'Send code')
    await code.tap()
    await page.keyboard.insertText('pending#state')
    assert.ok(await send.isEnabled())
    const original = await code.elementHandle()
    const watch = await dialog.evaluateHandle(el => {
      const changes = []
      const observer = new MutationObserver(records => {
        for (const change of records) changes.push(change.target.textContent)
      })
      observer.observe(el, { subtree: true, attributes: true, attributeFilter: ['disabled'] })
      return { observer, changes }
    })
    const id = await poll.promise
    assert.ok(await button(dialog, 'Down').isEnabled())
    assert.ok(await send.isEnabled())
    await f.push({ id, ...first })
    const later = await next.promise
    assert.deepEqual(await watch.evaluate(({ observer, changes }) => {
      observer.disconnect()
      return changes
    }), [])
    assert.ok(await original.evaluate(el => el === document.activeElement && el.value === 'pending#state'))
    // A changed desktop view with identical visible text must still clear
    // the old code, including a clipboard read that resolves afterwards.
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        readText: () => new Promise(resolve => { window.finishRead = resolve }),
      } })
    })
    await button(dialog, 'Paste').tap()
    await page.waitForFunction(() => !!window.finishRead)
    await f.push({ id: later, ...first, manualView: 'replaced' })
    await original.waitForElementState('hidden')
    await page.evaluate(() => window.finishRead('late#state'))
    assert.equal(await code.inputValue(), '')
    assert.ok(await send.isDisabled())
    assert.equal(sent(f, 'menu.key').length, 0)
  }, options())

  mobile('Claude login code pastes from phone, native menu and delayed keyboard without submitting', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 640 })
    f.respond = () => ({ output: 'Paste code here if prompted', manualView: 'entry', codeEntry: true })
    await open(f)
    await page.getByRole('button', { name: 'More session actions' }).tap()
    await button(page, 'Answer').tap()
    const dialog = page.getByRole('dialog', { name: 'Answer prompt' })
    const code = dialog.getByLabel('Claude login code')
    const paste = button(dialog, 'Paste')
    await code.waitFor()
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        readText: async () => { window.dispatchEvent(new Event('blur')); return '  demo#state\r\n' },
      } })
    })
    await paste.tap()
    await dialog.getByText(/Code ready/).waitFor()
    assert.equal(await code.inputValue(), 'demo#state')
    const native = raw => code.evaluate((el, raw) => {
      const e = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(e, 'clipboardData', { value: { getData: () => raw } })
      return el.dispatchEvent(e)
    }, raw)
    assert.equal(await native('\nsecond#state\n'), false)
    assert.equal(await code.inputValue(), 'second#state')
    await page.evaluate(() => { navigator.clipboard.readText = async () => { throw Error('denied') } })
    await paste.tap()
    await dialog.getByText(/Clipboard unavailable/).waitFor()
    assert.equal(await code.inputValue(), '')
    assert.equal(await native(''), true)
    await page.keyboard.insertText('keyboard#demo')
    assert.equal(await code.inputValue(), 'keyboard#demo')
    assert.equal(sent(f, 'menu.key').length, 0)
    await button(dialog, 'Send code').tap()
    await page.waitForTimeout(300)
    assert.deepEqual(sent(f, 'menu.key').map(q => q.text), ['keyboard#demo'])
  }, options())

  mobile('Claude login code goes to the verified screen once, outside chat and before a separate Enter', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 640 })
    pane(f).menu = { id: 'm', held: 'dialog', view: 'held' }
    await f.push(f.snapshot)
    await open(f)
    await page.getByText(/Use … → Answer for prompts and login codes/).waitFor()
    const draft = page.locator('.composer textarea')
    await draft.fill('Keep this draft')
    const prompt = 'Login\nPaste code here if prompted\n>\nesc to cancel'
    let screen = { output: prompt, manualView: 'empty', codeEntry: true }
    f.respond = q => {
      if (q.op === 'menu.key') screen = q.key === 'enter'
        ? { output: 'Done', manualView: 'done' } : { output: 'Code received', manualView: 'received' }
      return screen
    }
    await page.getByRole('button', { name: 'More session actions' }).tap()
    await button(page, 'Answer').tap()
    const dialog = page.getByRole('dialog', { name: 'Answer prompt' })
    const code = dialog.getByLabel('Claude login code')
    const paste = button(dialog, 'Send code')
    await dialog.getByText(/Claude may display/).waitFor()
    assert.ok(await code.evaluate(el => el instanceof HTMLTextAreaElement && el.rows === 1))
    assert.equal(await code.getAttribute('data-bwignore'), 'true')
    assert.equal(await code.getAttribute('autocomplete'), 'off')
    assert.ok(await paste.isDisabled())
    for (const invalid of ['two words', 'x'.repeat(2049), '€']) {
      await code.fill(invalid)
      assert.ok(await paste.isDisabled())
    }
    await code.fill('valid')
    assert.equal(await code.evaluate(input => {
      const event = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', { value: { getData: () => 'one\ntwo' } })
      return input.dispatchEvent(event)
    }), false)
    assert.equal(await code.inputValue(), '')
    assert.ok(await paste.isDisabled())
    const token = 'offline-only#' + 'x'.repeat(350)
    await code.fill(token)
    await page.setViewportSize({ width: 320, height: 304 })
    await page.waitForFunction(() => {
      const dialog = document.querySelector('.manual-answer')
      return dialog.getBoundingClientRect().bottom <= 304 &&
        dialog.querySelector('.login-code button').getBoundingClientRect().bottom <= 304 &&
        dialog.scrollWidth <= dialog.clientWidth
    })
    await code.press('Enter')
    assert.equal(sent(f, 'menu.key').length, 0)
    await paste.tap()
    await dialog.getByText('Code received').waitFor()
    assert.equal(await code.count(), 0)
    const [q] = sent(f, 'menu.key')
    assert.deepEqual([q.agent, q.generation, q.menu, q.view, q.confirmed, q.text, q.key],
      ['claude-code', 'g1', 'manual', 'empty', true, token, undefined])
    await button(dialog, 'Enter').tap()
    assert.equal(sent(f, 'menu.key').length, 1)
    await button(dialog, 'Send Enter').tap()
    await dialog.getByText('Done', { exact: true }).waitFor()
    await button(dialog, 'Close answer controls').tap()
    assert.deepEqual(sent(f, 'menu.key').map(q => [q.key, q.view]), [[undefined, 'empty'], ['enter', 'received']])
    assert.equal(sent(f, 'prompt.send').length, 0)
    assert.equal(await draft.inputValue(), 'Keep this draft')
    assert.ok(!await page.evaluate(token => document.body.textContent.includes(token) ||
      JSON.stringify([localStorage, sessionStorage, history.state, location.href]).includes(token), token))
  }, options())

  mobile('Claude login code requires desktop verification and survives clipboard blur and clears on stale view, failure and close', async f => {
    const { page } = f
    let screen = { output: 'Paste code here if prompted', manualView: 'unverified' }
    f.respond = q => q.op === 'menu.key' ? { error: 'Login screen expired.' } : screen
    await open(f)
    await page.getByRole('button', { name: 'More session actions' }).tap()
    await button(page, 'Answer').tap()
    const dialog = page.getByRole('dialog', { name: 'Answer prompt' })
    const code = dialog.getByLabel('Claude login code')
    const paste = button(dialog, 'Send code')
    await dialog.getByText(screen.output).waitFor()
    assert.equal(await code.count(), 0)
    screen = { ...screen, manualView: 'v1', codeEntry: true }
    await code.fill('offline-only')
    await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    assert.equal(await code.inputValue(), 'offline-only')
    await code.fill('stale')
    const old = await code.elementHandle()
    screen = { ...screen, manualView: 'v2' }
    await old.waitForElementState('hidden')
    assert.equal(await code.inputValue(), '')
    assert.ok(await paste.isDisabled())
    assert.equal(sent(f, 'menu.key').length, 0)
    await code.fill('fresh')
    await paste.tap()
    await dialog.getByText('Login screen expired.').waitFor()
    assert.equal(await code.inputValue(), '')
    assert.ok(await paste.isDisabled())
    await code.fill('discard')
    await button(dialog, 'Close answer controls').tap()
    await page.getByRole('button', { name: 'More session actions' }).tap()
    await button(page, 'Answer').tap()
    assert.equal(await code.inputValue(), '')
    assert.deepEqual(sent(f, 'menu.key').map(q => [q.view, q.text]), [['v2', 'fresh']])
  }, options())

  mobile('manual answer in Chat reaches a missed Claude prompt after a blocked send and keeps the draft', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 640 })
    let view = 1
    function live() {
      return { manualView: 'v' + view, output: [
        'Previous output\n'.repeat(30), 'Auto mode works better when it knows your environment.',
        view === 1 ? '❯ 1. Yes' : '  1. Yes', view === 1 ? '  2. Not now' : '❯ 2. Not now',
        "  3. Don't show again", 'Enter to confirm · esc to cancel', '❯ merge it into dev',
        'Usage details\n'.repeat(4), 'auto mode on',
      ].join('\n') }
    }
    f.respond = q => {
      if (q.op === 'prompt.send') return { error: 'Enter was not sent. Your text may be in the message field on the PC.' }
      if (q.op === 'menu.key') view++
      return live()
    }
    await open(f)
    const field = page.locator('.composer textarea')
    await field.fill('merge it into dev')
    await button(page, 'Send').tap()
    await page.getByText(/^Enter was not sent/).waitFor()
    await page.getByRole('button', { name: 'More session actions' }).tap()
    await button(page, 'Answer').tap()
    const dialog = page.getByRole('dialog', { name: 'Answer prompt' })
    await dialog.locator('pre').filter({ hasText: '❯ 1. Yes' }).waitFor()
    assert.ok(await dialog.locator('pre').evaluate(el => {
      return !el.querySelector('.question-selected') && el.scrollHeight - el.scrollTop <= el.clientHeight + 1 &&
        el.textContent.endsWith('auto mode on')
    }))
    await shot(page, 'manual-answer')
    await button(dialog, 'Down').tap()
    await dialog.locator('pre').filter({ hasText: '❯ 2. Not now' }).waitFor()
    await button(dialog, 'Enter').tap()
    await dialog.getByText(/grant permission or send a draft/).waitFor()
    await button(dialog, 'Cancel').tap()
    assert.equal(sent(f, 'menu.key').length, 1)
    await button(dialog, 'Enter').tap()
    await button(dialog, 'Send Enter').tap()
    await button(dialog, 'Enter').waitFor()
    await button(dialog, 'Close answer controls').tap()
    assert.equal(await field.inputValue(), 'merge it into dev')
    assert.equal(sent(f, 'prompt.send').length, 1)
    assert.ok(sent(f, 'pane.read').every(q => q.manual && q.generation === 'g1' && q.offset === undefined))
    assert.deepEqual(sent(f, 'menu.key').map(q => [q.agent, q.generation, q.menu, q.key, q.view, q.confirmed]), [
      ['claude-code', 'g1', 'manual', 'down', 'v1', undefined], ['claude-code', 'g1', 'manual', 'enter', 'v2', true],
    ])
  }, options())

  mobile('slow answer preview accepts a current view received after the ordinary refresh interval', async f => {
    const { page } = f
    f.respond = async q => {
      if (q.op === 'pane.read' && !sent(f, 'menu.key').length) {
        await new Promise(resolve => setTimeout(resolve, 1800))
        return { output: 'Slow connection', manualView: 'slow' }
      }
      return { output: 'Key received', manualView: 'next' }
    }
    await open(f)
    await page.getByRole('button', { name: 'More session actions' }).tap()
    await button(page, 'Answer').tap()
    const dialog = page.getByRole('dialog', { name: 'Answer prompt' })
    await dialog.getByText('Reading the screen…').waitFor()
    assert.ok(await button(dialog, 'Down').isDisabled())
    await dialog.getByText('Slow connection').waitFor()
    await button(dialog, 'Down').tap()
    await dialog.getByText('Key received').waitFor()
    assert.deepEqual(sent(f, 'menu.key').map(q => [q.key, q.view]), [['down', 'slow']])
  }, options('codex'))

  mobile('manual answer never jumps to a numbered message above a different prompt', async f => {
    const { page } = f
    const output = ['› 1. old message', 'Previous output\n'.repeat(60),
      '❯ Yes', '  No', 'Enter to confirm · Esc to cancel'].join('\n')
    f.respond = () => ({ output, manualView: 'view' })
    await open(f)
    await page.getByRole('button', { name: 'More session actions' }).tap()
    await button(page, 'Answer').tap()
    const preview = page.getByLabel('Screen of this pane')
    await preview.filter({ hasText: '❯ Yes' }).waitFor()
    assert.ok(await preview.evaluate(el => !el.querySelector('.question-selected') &&
      el.scrollTop > 0 && el.scrollHeight - el.scrollTop <= el.clientHeight + 1))
  }, options('codex'))

  mobile('manual answer in Live output uses fresh Codex screens and confirms each non-arrow key', async f => {
    const { page } = f
    await page.setViewportSize({ width: 568, height: 320 })
    let view = 1
    f.respond = q => {
      if (q.op === 'menu.key') view++
      return { output: 'Current screen ' + view, manualView: 'v' + view }
    }
    await open(f)
    await button(page, 'Show session controls').tap()
    await button(page, 'Live output').tap()
    await page.getByText('12 passed').waitFor()
    await page.getByRole('button', { name: 'More session actions' }).tap()
    await button(page, 'Answer').tap()
    const dialog = page.getByRole('dialog', { name: 'Answer prompt' })
    await dialog.getByText('Current screen 1').waitFor()
    const names = ['Up', 'Left', 'Right', 'Tab', 'Space', 'Esc', 'Enter']
    for (const [i, name] of names.entries()) {
      const key = button(dialog, name)
      const box = await key.boundingBox()
      assert.ok(box.height >= 44 && box.y + box.height <= 320)
      await key.tap()
      if (i >= 3) {
        assert.equal(sent(f, 'menu.key').length, i)
        await button(dialog, 'Send ' + name).tap()
      }
      await dialog.getByText('Current screen ' + (i + 2)).waitFor()
    }
    assert.deepEqual(sent(f, 'menu.key').map(q => [q.agent, q.key, q.view, q.confirmed]),
      names.map((name, i) => ['codex', name === 'Esc' ? 'escape' : name.toLowerCase(), 'v' + (i + 1), i >= 3 || undefined]))
  }, options('codex'))

  mobile('manual answer withdraws stale consent and refuses unavailable or changed screens without replay', async f => {
    const { page } = f
    let screen = { output: 'Reviewing' }
    f.respond = q => q.op === 'menu.key' ? { error: 'The PC refused this key.' } : screen
    await open(f)
    pane(f).menu = { id: 'm', view: 'old', held: 'dialog', review: true, pages: true }
    await f.push(f.snapshot)
    await page.getByRole('button', { name: 'More session actions' }).tap()
    await button(page, 'Answer').tap()
    const dialog = page.getByRole('dialog', { name: 'Answer prompt' })
    await dialog.getByText(/Use Page down/).waitFor()
    assert.ok(await button(dialog, 'Enter').isDisabled())
    delete pane(f).menu
    await f.push(f.snapshot)
    screen = { output: 'Current screen', manualView: 'v1' }
    await button(dialog, 'Enter').tap()
    await button(dialog, 'Send Enter').waitFor()
    // Same visible text, but a different selection on the PC.
    screen = { ...screen, manualView: 'v2' }
    await dialog.getByText(/Screen changed/).waitFor()
    assert.equal(await button(dialog, 'Send Enter').count(), 0)
    assert.equal(sent(f, 'menu.key').length, 0)
    await button(dialog, 'Back to keys').tap()
    await button(dialog, 'Down').tap()
    await dialog.getByText('The PC refused this key.').waitFor()
    screen = { error: 'Unavailable' }
    await dialog.getByText(/No current screen/).waitFor()
    assert.ok(await button(dialog, 'Down').isDisabled())
    screen = { output: 'Another screen', manualView: 'v3' }
    await button(dialog, 'Esc').tap()
    await button(dialog, 'Send Esc').waitFor()
    pane(f).generation = 'g2'
    await f.push(f.snapshot)
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(sent(f, 'menu.key').map(q => [q.key, q.view]), [['down', 'v2']])
  }, options('codex'))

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
    const changed = Promise.withResolvers()
    f.respond = q => {
      if (q.op === 'slash.send' && q.text === '/model haiku') changed.resolve()
      return q.op === 'command.list' ? { catalog } : {}
    }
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
    await button(page, 'Show session controls').tap()
    await f.push(f.snapshot)
    await model.getByText('high').waitFor()
    await model.tap()
    await dialog.getByRole('button', { name: /Haiku 5.5/ }).tap()
    await dialog.waitFor({ state: 'detached' })
    await changed.promise
    assert.deepEqual(sent(f, 'slash.send').map(q => [q.text, q.agent, q.slash, q.confirmed]), [
      ['/effort high', 'claude-code', 'ready', undefined], ['/model haiku', 'claude-code', 'ready', undefined],
    ])
    await button(page, 'Show session controls').tap()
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
