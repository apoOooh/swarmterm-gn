import assert from 'node:assert/strict'
import { inventory } from './mobile-fixture.mjs'

const accountDialog = page => page.locator('dialog[open]:not(.session-sheet)')
const button = (page, name) => page.getByRole('button', { name, exact: true })
async function open(f, agent = 'codex', controls = true) {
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
  if (controls) {
    await button(f.page, 'Show session controls').tap()
    await f.page.locator('.pane-account').waitFor()
  }
  return pane
}

export function registerAccounts(mobile) {
  for (const agent of ['codex', 'claude-code']) mobile(agent + ' live usage follows working chat with controls closed', async f => {
    const pane = await open(f, agent, false)
    const quota = f.page.locator('.session-quota')
    await quota.filter({ hasText: '5H 32% · 7D 67%' }).waitFor()
    pane.status = 'working'
    const account = f.snapshot.launch[0].accounts[0]
    account.usage = { at: Date.now(), fiveHour: { pct: 48 }, sevenDay: { pct: 78 } }
    await f.push(f.snapshot)
    await quota.filter({ hasText: '5H 48% · 7D 78%' }).waitFor()
    delete account.usage.fiveHour
    await f.push(f.snapshot)
    await quota.filter({ hasText: /^7D 78%$/ }).waitFor()
    assert.equal(f.requests.some(q => q.op === 'account.refresh'), false)
  })

  mobile('session menu shows local reset times for only the active account windows', async f => {
    const { page } = f
    const pane = await open(f, 'claude-code')
    const rows = page.locator('.pane-account .account-window')
    const usage = f.snapshot.launch[0].accounts[0].usage
    const expected = await page.evaluate(seconds => new Intl.DateTimeFormat(undefined,
      { weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(seconds * 1000), usage.sevenDay.resetsAt)
    delete usage.fiveHour
    await f.push(f.snapshot)
    await rows.filter({ hasText: expected }).waitFor()
    await rows.nth(1).waitFor({ state: 'detached' })
    assert.match(await rows.textContent(), /7d 67% usedResets /)
    pane.account.current = 'b'
    await f.push(f.snapshot)
    await rows.filter({ hasText: 'Reset unknown' }).waitFor()
    assert.equal(await rows.count(), 1)
  })

  mobile('header aligns account and model and reserves usage through account changes', async f => {
    const { page } = f
    const pane = await open(f, 'claude-code')
    await button(page, 'Hide session controls').tap()
    pane.model = { name: 'Opus 5.6', effort: 'medium' }
    pane.status = 'working'
    pane.name = 'Continue (Branch 5)'
    const accounts = f.snapshot.launch[0].accounts
    accounts[0].name = 'Max (Apo)'
    await f.push(f.snapshot)
    assert.equal(await page.locator('.session-bar').getByText('Answer', { exact: true }).count(), 0)
    const quota = page.locator('.session-quota')
    await page.locator('.session-meta bdi').filter({ hasText: 'Max (Apo)' }).waitFor()
    assert.equal(await quota.textContent(), '5H 32% · 7D 67%')
    for (const width of [320, 390, 555, 1024]) {
      await page.setViewportSize({ width, height: 740 })
      assert.ok(await quota.evaluate(el => {
        const rect = el.getBoundingClientRect()
        const bar = el.closest('button').getBoundingClientRect()
        return rect.left >= bar.left && rect.right <= bar.right + 1 && bar.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1
      }))
      assert.ok(await page.locator('.session-toggle').evaluate(el => {
        const [title, meta] = Array.from(el.children, child => child.getBoundingClientRect())
        const box = el.getBoundingClientRect()
        return Math.abs(title.height - meta.height) < 1 &&
          Math.abs(meta.top + meta.height / 2 - box.top - box.height * 0.75) < 1
      }))
      if (width === 555) {
        const centers = await page.locator('.session-meta > *').evaluateAll(nodes =>
          nodes.map(n => n.getBoundingClientRect().top + n.offsetHeight / 2))
        assert.ok(centers.length >= 3 && Math.max(...centers) - Math.min(...centers) <= 1)
      }
    }
    const colors = new Set()
    for (const [status, label] of [['working', 'Working'], ['blocked', 'Needs input'], ['idle', 'Idle']]) {
      pane.status = status
      await f.push(f.snapshot)
      const dot = page.locator('.session-meta .pane-state[data-state="' + status + '"]')
      await dot.waitFor()
      assert.equal(await dot.innerText(), '')
      assert.match(await page.locator('.session-toggle').getAttribute('aria-description'), new RegExp(label))
      colors.add(await dot.evaluate(el => getComputedStyle(el, '::before').backgroundColor))
      await button(page, 'More session actions').tap()
      await page.locator('.session-controls header').getByText(label, { exact: true }).waitFor()
      await button(page, 'Hide session controls').tap()
    }
    assert.equal(colors.size, 3)
    pane.account.current = 'b'
    await f.push(f.snapshot)
    await quota.filter({ hasText: '5H 0%' }).waitFor()
    accounts[1].usage = { at: Date.now(), sevenDay: { pct: 100 } }
    await f.push(f.snapshot)
    await quota.filter({ hasText: '7D 100%' }).waitFor()
    pane.account.current = 'c'
    await f.push(f.snapshot)
    await quota.filter({ hasText: 'Usage —' }).waitFor()
  })

  mobile('pane accounts show resets, preserve drafts and withdraw stale consent at 320px', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 680 })
    const pane = await open(f)
    const bar = page.locator('.pane-account')
    assert.match(await bar.textContent(), /Work.*5h 32%.*7d 67%/)
    assert.equal(await bar.getByText(/Resets /).count(), 2)
    assert.ok(await bar.locator('.account-window span').evaluateAll(nodes =>
      nodes.every(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1)))
    const screenshot = process.env.REMOTE_ACCOUNT_SCREEN
    if (screenshot) await page.screenshot({ path: screenshot + '-chat.png' })
    await button(page, 'Hide session controls').tap()
    await page.getByLabel('Message codex').fill('My draft')
    await button(page, 'Show session controls').tap()
    await bar.click()
    const picker = accountDialog(page)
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
    await button(page, 'Hide session controls').tap()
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
    await button(page, 'Hide session controls').tap()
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
    await button(page, 'Queue').click()
    await page.getByRole('region', { name: 'Waiting messages' }).getByText('Wait for chat').waitFor()
    await field.fill('Unsent draft')
    await field.press('Escape')
    if (process.env.REMOTE_ACCOUNT_SCREEN)
      await page.screenshot({ path: process.env.REMOTE_ACCOUNT_SCREEN + '-waiting.png' })
    await button(page, 'Show session controls').tap()
    await page.locator('.pane-account').click()
    await accountDialog(page).getByText('Personal').click()
    await button(page, 'Switch account').click()
    assert.equal((await confirmed.promise).action, 'pick')
    Object.assign(pane, { status: 'idle', generation: 'new', action: undefined, input: undefined, question: undefined })
    Object.assign(pane.account, { current: 'b', revision: 'new' })
    await f.push(f.snapshot)
    await button(page, 'Show session controls').tap()
    await page.locator('.pane-account').getByText('Personal').waitFor()
    await page.getByText('Not sent · Previous message').waitFor()
    assert.deepEqual(await page.locator('.previous textarea').evaluateAll(rows => rows.map(row => row.value)),
      ['Wait for chat', 'Unsent draft'])
    assert.equal(await field.inputValue(), '')
    assert.equal(f.requests.filter(q => q.op === 'prompt.send').length, 1)
  })

  mobile('the account sheet says what to do when a pane cannot switch', async f => {
    const { page } = f
    const pane = await open(f, 'claude-code')
    const picker = page.getByRole('dialog', { name: 'Claude Code accounts' })
    for (const [state, text] of [
      [{ canSwitch: false, problem: 'unverified' }, /Send a message in this chat, then choose/],
      [{ canSwitch: true, recovery: 'restarting' }, 'Restarting Claude'],
      [{ canSwitch: true, recovery: 'copying' }, 'Copying conversation'],
      [{ canSwitch: true, recovery: 'resuming' }, 'Resuming interrupted work'],
      [{ canSwitch: true, recovery: 'attention' }, 'Check the conversation before continuing'],
      [{ canSwitch: true, failed: true, problem: 'conversation' }, /^Switch failed\. The saved conversation does not match/],
      [{ canSwitch: true, failed: true, problem: 'from-a-newer-pc' }, 'Switch failed. Check your PC.'],
      [{ canSwitch: false }, /requires a live conversation/],
    ]) {
      pane.account = { revision: 'r', current: 'a', pooled: false, ...state }
      await f.push(f.snapshot)
      await page.locator('.pane-account').tap()
      await picker.getByRole('status').filter({ hasText: text }).waitFor()
      assert.equal(await picker.getByRole('status').count(), 1)
      await button(picker, 'Close accounts').tap()
    }
  })

  mobile('pane accounts confirm only the displayed queued switch at 320px', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 680 })
    const pane = await open(f, 'claude-code')
    pane.account = { revision: 'hold', current: 'a', canSwitch: true,
      pending: { target: 'b', hold: 'subagents', canForce: true } }
    await f.push(f.snapshot)
    const bar = page.locator('.pane-account')
    await bar.getByText(/Subagents/).click()
    await button(page, 'Switch now').click({ timeout: 3000 })
    await page.getByText(/unsent PC input/).waitFor()
    const dialog = page.getByRole('dialog', { name: 'Switch account now?' })
    await dialog.locator('#confirm-target').filter({ hasText: 'Work → Personal' }).waitFor()
    assert.ok(await button(dialog, 'Switch now').evaluate(el => el.classList.contains('confirm-danger')))
    pane.account.revision = 'new'
    pane.account.pending.hold = 'draft'
    await f.push(f.snapshot)
    await page.getByText(/unsent PC input/).waitFor({ state: 'hidden' })
    assert.equal(f.requests.some(q => q.op === 'account.force'), false)
    await bar.click()
    await button(page, 'Switch now').click()
    const confirmed = Promise.withResolvers()
    f.respond = q => { confirmed.resolve(q); return { error: 'Could not change account.' } }
    await button(page, 'Switch now').click()
    const sheet = page.getByRole('dialog', { name: 'Session actions' })
    await sheet.getByRole('status').filter({ hasText: 'Could not change account.' }).waitFor()
    await button(sheet, 'Dismiss notice').tap()
    assert.equal(await page.getByText('Could not change account.').count(), 0)
    const q = await confirmed.promise
    assert.equal(q.op, 'account.force')
    assert.equal(q.confirmed, true)
    assert.equal(q.accountRevision, 'new')
    assert.equal(q.account, 'b')
  })

  mobile('pane accounts explain Claude holds and guard cancellation', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 480 })
    const pane = await open(f, 'claude-code')
    pane.status = 'blocked'
    pane.action = 'question'
    pane.question = 'Approve this action?'
    pane.account.pending = { target: 'b', hold: 'agent-working' }
    pane.account.revision = 'queued'
    await f.push(f.snapshot)
    await page.locator('.pane-account').getByText('Queued').click()
    await page.getByText(/Queued · Personal · Agent working/).waitFor()
    assert.equal(await button(page, 'Switch now').count(), 0)
    await button(page, 'Cancel switch').click()
    const dialog = page.getByRole('dialog', { name: 'Cancel queued switch?' })
    await dialog.getByText(/Keep Work · Cancel switch to Personal/).waitFor()
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth))
    assert.equal(await dialog.locator('.confirm-danger').count(), 0)
    await button(dialog, 'Keep queued').click()
    await dialog.waitFor({ state: 'detached' })
    assert.equal(f.requests.some(q => q.op === 'account.cancel'), false)
    await page.locator('.pane-account').click()
    await button(page, 'Cancel switch').click()
    const confirmed = Promise.withResolvers()
    f.respond = q => { confirmed.resolve(q); return {} }
    await button(dialog, 'Cancel switch').click()
    const q = await confirmed.promise
    assert.equal(q.op, 'account.cancel')
    assert.equal(q.accountRevision, 'queued')
    assert.equal(q.account, 'b')
    assert.equal(f.requests.some(q => q.op === 'account.refresh'), false)
  })

  const pools = [
    { id: 'p1', revision: 'v1', name: 'Rotation', threshold: 90, weeklyThreshold: 92, whenExhausted: 'resume',
      members: [{ account: 'a', state: 'available' }, { account: 'b', state: 'unavailable', blocked: true }] },
    { id: 'p2', revision: 'v2', name: 'Night', threshold: 80, whenExhausted: 'notify', members: [{ account: 'b', state: 'unknown' }] },
  ]
  async function openPools(f, catalog = { pools }) {
    const pane = await open(f, 'claude-code')
    pane.account = { revision: 'r', current: 'a', canSwitch: true, pooled: false }
    f.snapshot.launch[0].pools = { separateThresholds: true, ...structuredClone(catalog) }
    f.snapshot.launch[0].pools.keys = { a: 'ka', b: 'kb', c: 'kc' }
    await f.push(f.snapshot)
    return pane
  }
  // Every request that changes something, without ids.
  const changes = f => f.requests.filter(q => /^pool\.|\.create$/.test(q.op)).map(({ id, ...q }) => q)
  const target = { workspaceId: 'w', paneId: 'p', generation: 'g1', agent: 'claude-code', accountRevision: 'r' }

  mobile('pool approval preserves keyboard focus while the PC is busy and cannot replay', async f => {
    const { page } = f
    const delayed = Promise.withResolvers()
    f.respond = q => q.op === 'pool.join' ? delayed.promise : {}
    await openPools(f)
    const bar = page.locator('.pane-account')
    await bar.press('Enter')
    await accountDialog(page).locator('.account-row').filter({ hasText: 'Rotation' }).press('Enter')
    await button(page, 'Use pool').press('Enter')
    await f.untilRequest(rows => rows.some(q => q.op === 'pool.join'))
    assert.ok(await bar.isDisabled())
    assert.ok(await bar.evaluate(el => document.activeElement === el))
    await page.keyboard.press('Enter')
    assert.equal(await accountDialog(page).count(), 0)
    delayed.resolve({ note: 'Joined Rotation.' })
    await page.getByText('Joined Rotation.', { exact: true }).waitFor()
    assert.ok(await bar.isEnabled())
    assert.ok(await bar.evaluate(el => document.activeElement === el))
    assert.equal(changes(f).length, 1)
  })

  mobile('account pools can be joined, steered and left from session actions at 320px', async f => {
    const { page } = f
    // Closing a dialog precedes encrypted delivery to the fixture.
    const joined = Promise.withResolvers()
    const left = Promise.withResolvers()
    f.respond = q => {
      if (q.op === 'pool.join') joined.resolve()
      if (q.op === 'pool.leave') left.resolve()
      return q.op === 'pool.join' ? { note: 'Joined Rotation.' } : {}
    }
    await page.setViewportSize({ width: 320, height: 680 })
    const pane = await openPools(f)
    const bar = page.locator('.pane-account')
    assert.ok(await bar.isVisible())
    await bar.tap()
    const picker = accountDialog(page)
    await picker.getByText('Work → Personal · moves on at 90% of 5h or 92% of weekly usage').waitFor()
    assert.ok(await picker.evaluate(el => el.scrollWidth <= el.clientWidth))
    const shot = process.env.REMOTE_ACCOUNT_SCREEN
    if (shot) await page.screenshot({ path: shot + '-pools.png' })
    await picker.getByText('Rotation', { exact: true }).tap()
    await picker.getByText(/Work → Rotation at 90% of 5h or 92% of weekly usage/).waitFor()
    await button(page, 'Use pool').tap()
    await picker.waitFor({ state: 'detached' })
    await joined.promise
    await page.locator('.session-sheet').getByRole('status').filter({ hasText: 'Joined Rotation.' }).waitFor()
    assert.deepEqual(changes(f), [{ ...target, op: 'pool.join', pool: 'p1', poolRevision: 'v1' }])

    Object.assign(pane.account, { pooled: true, pool: 'p1', rotation: {
      reason: { window: 'seven-day', pct: 94, threshold: 92, resetsAt: 1800000000 },
      status: 'Waiting for idle', next: 'b', canSwitch: true, canSkip: true } })
    await f.push(f.snapshot)
    await bar.getByText('Rotation › Work').waitFor()
    await bar.getByText('Waiting for idle').waitFor()
    const reason = /Weekly usage 94% · Threshold 92% · Reset /
    await bar.getByText(reason).waitFor()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 320))
    if (shot) await page.screenshot({ path: shot + '-pooled.png' })
    await bar.tap()
    await picker.getByText('Using Work in Rotation').waitFor()
    await picker.getByText(reason).waitFor()
    await button(page, 'Switch to Personal when idle').tap()
    await picker.locator('#confirm-target').filter({ hasText: 'Work → Personal' }).waitFor()
    await button(page, 'Switch when idle').tap()
    await bar.tap()
    await button(page, 'Skip Personal').tap()
    await bar.tap()
    await button(page, 'Pause rotation').tap()
    await bar.tap()
    await button(page, 'Leave pool').tap()
    await page.getByText('Leave account pool?').waitFor()
    await picker.locator('#confirm-target').filter({ hasText: 'Rotation · Keep Work' }).waitFor()
    await button(page, 'Leave pool').tap()
    await picker.waitFor({ state: 'detached' })
    await left.promise
    assert.deepEqual(changes(f).slice(1), [
      { ...target, op: 'pool.rotate', rotate: 'switch', account: 'b' },
      { ...target, op: 'pool.rotate', rotate: 'skip', account: 'b' },
      { ...target, op: 'pool.rotate', rotate: 'pause' },
      { ...target, op: 'pool.leave' },
    ])
  })

  mobile('account pools can be edited while the pane changes and report a refusal', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 680 })
    const pane = await openPools(f)
    await page.locator('.pane-account').tap()
    await button(page, 'Edit Rotation').tap()
    const name = page.getByLabel('Name')
    await name.fill('Day')
    // A poll with a new revision must not close or reset the form.
    pane.account.revision = 'r2'
    f.snapshot.launch[0].pools.pools[0].revision = 'v9'
    await f.push(f.snapshot)
    await page.getByLabel('Add account').selectOption({ label: 'Design and development '.repeat(2) })
    await button(page, 'Move Personal up').tap()
    await button(page, 'Remove Work').tap()
    await page.getByLabel('5-hour threshold').fill('20')
    await button(page, 'Save pool').tap()
    await page.getByRole('alert').filter({ hasText: /50.*99/ }).waitFor()
    assert.deepEqual(changes(f), [])
    await page.getByLabel('5-hour threshold').fill('85')
    const weekly = page.getByLabel('Weekly threshold')
    assert.equal(await weekly.inputValue(), '92')
    await weekly.fill('10')
    await button(page, 'Save pool').tap()
    await page.getByRole('alert').filter({ hasText: /weekly threshold.*50.*99/ }).waitFor()
    assert.deepEqual(changes(f), [])
    await weekly.fill('96')
    await page.getByLabel('When every account is used up').selectOption('notify')
    const shot = process.env.REMOTE_ACCOUNT_SCREEN
    if (shot) await page.screenshot({ path: shot + '-editor.png' })
    assert.ok(await accountDialog(page).evaluate(el => el.scrollWidth <= el.clientWidth))
    f.respond = q => q.op === 'pool.save' ? { error: 'The pool changed.' } : {}
    await button(page, 'Save pool').tap()
    await page.getByText('The pool changed.').waitFor()
    assert.equal(await name.inputValue(), 'Day')
    f.respond = () => ({})
    await button(page, 'Clear limit of Personal').tap()
    await button(page, 'Save pool').tap()
    await accountDialog(page).waitFor({ state: 'detached' })
    const saved = { op: 'pool.save', pool: 'p1', poolRevision: 'v1', name: 'Day', members: ['b', 'c'], threshold: 85, weeklyThreshold: 96,
      whenExhausted: 'notify' }
    assert.deepEqual(changes(f), [saved, { op: 'pool.unblock', pool: 'p1', poolRevision: 'v1', account: 'b' }, saved])
    await page.locator('.pane-account').tap()
    await button(page, 'Edit Night').tap()
    await button(page, 'Delete').tap()
    await button(page, 'Delete pool').tap()
    await accountDialog(page).waitFor({ state: 'detached' })
    assert.deepEqual(changes(f).at(-1), { op: 'pool.delete', pool: 'p2', poolRevision: 'v2' })
  })

  mobile('the first account pool asks for the terms risk, and a policy hides pools', async f => {
    const { page } = f
    await openPools(f, { pools: [], risk: true })
    const bar = page.locator('.pane-account')
    await bar.tap()
    await button(page, 'New pool').tap()
    await page.getByLabel('Name').fill('Night')
    await page.getByLabel('Add account').selectOption({ label: 'Work' })
    await button(page, 'Save pool').tap()
    await page.getByText('Confirm the terms risk first.').waitFor()
    await page.getByRole('checkbox').check()
    await button(page, 'Save pool').tap()
    await accountDialog(page).waitFor({ state: 'detached' })
    assert.deepEqual(changes(f), [{ op: 'pool.save', name: 'Night', members: ['a'], threshold: 85, weeklyThreshold: 95,
      whenExhausted: 'resume', confirmed: true }])
    f.snapshot.launch[0].pools = { pools: [], locked: true }
    await f.push(f.snapshot)
    await bar.tap()
    await page.getByText('Your organisation turned account pools off.').waitFor()
    assert.equal(await button(page, 'New pool').count(), 0)
  })

  mobile('an older PC receives only its supported pool threshold', async f => {
    const { page } = f
    await openPools(f, { separateThresholds: undefined, pools: [pools[1]] })
    await page.locator('.pane-account').tap()
    await button(page, 'Edit Night').tap()
    assert.equal(await page.getByLabel('Weekly threshold').count(), 0)
    await page.getByLabel('Move on at percent used').fill('87')
    await button(page, 'Save pool').tap()
    await accountDialog(page).waitFor({ state: 'detached' })
    assert.deepEqual(changes(f), [{ op: 'pool.save', pool: 'p2', poolRevision: 'v2', name: 'Night',
      members: ['b'], threshold: 87, whenExhausted: 'notify' }])
  })

  mobile('a new session can start in an account pool', async f => {
    const { page } = f
    await openPools(f)
    await button(page, 'New session').tap()
    await page.getByRole('button', { name: /^Pool: Rotation/ }).tap()
    f.respond = q => q.op === 'session.create' ? { error: 'Stop here.' } : {}
    await button(page, 'Start session').tap()
    await page.getByText('Stop here.').waitFor()
    const [q] = changes(f)
    assert.equal(q.op, 'session.create')
    assert.deepEqual([q.pool, q.poolRevision, q.account], ['p1', 'v1', undefined])
  })

  mobile('a pool editor survives a lost connection and a restarted pane, then saves with new handles', async f => {
    const { page } = f
    const pane = await openPools(f)
    await page.locator('.pane-account').tap()
    await button(page, 'Edit Rotation').tap()
    await page.getByLabel('Name').fill('Evening')
    const connections = f.connections
    f.hold = true
    // The PC hands out new account handles to every connection, and a rename
    // gives another account the old name.
    const [{ accounts }] = f.snapshot.launch
    for (const row of accounts) row.id = 'new-' + row.id
    f.snapshot.launch[0].pools.keys = { 'new-a': 'ka', 'new-b': 'kb', 'new-c': 'kc' }
    accounts[0].name = 'Old work'
    accounts[2].name = 'Work'
    for (const pool of f.snapshot.launch[0].pools.pools) for (const m of pool.members) m.account = 'new-' + m.account
    Object.assign(pane, { generation: 'restarted' })
    Object.assign(pane.account, { current: 'new-a', revision: 'later' })
    f.disconnect(4000)
    await page.getByText('Reconnecting. Your changes are kept here.').waitFor()
    assert.ok(await button(page, 'Save pool').isDisabled())
    await page.getByText('Reconnecting. Your changes are kept here.').waitFor({ state: 'detached' })
    assert.ok(f.connections > connections)
    assert.equal(await page.getByLabel('Name').inputValue(), 'Evening')
    await button(page, 'Remove Old work').waitFor()
    // An account removed on the PC blocks the save until it is taken out.
    const removed = accounts.splice(1, 1)
    await f.push(f.snapshot)
    await page.getByText('No longer available', { exact: true }).waitFor()
    await button(page, 'Save pool').tap()
    await page.getByRole('alert').filter({ hasText: 'Personal is no longer available' }).waitFor()
    assert.deepEqual(changes(f), [])
    accounts.splice(1, 0, ...removed)
    await f.push(f.snapshot)
    await page.getByText('No longer available', { exact: true }).waitFor({ state: 'detached' })
    await button(page, 'Save pool').tap()
    await accountDialog(page).waitFor({ state: 'detached' })
    assert.deepEqual(changes(f), [{ op: 'pool.save', pool: 'p1', poolRevision: 'v1', name: 'Evening',
      members: ['new-a', 'new-b'], threshold: 90, weeklyThreshold: 92, whenExhausted: 'resume' }])
    assert.ok(await page.locator('.session-toggle').evaluate(el => el === document.activeElement))
  })

  mobile('a late save never closes another pool’s editor', async f => {
    const { page } = f
    await openPools(f)
    const saving = Promise.withResolvers()
    f.respond = q => {
      if (q.op !== 'pool.save') return {}
      saving.resolve(q)
    }
    await page.locator('.pane-account').tap()
    await button(page, 'Edit Rotation').tap()
    await button(page, 'Save pool').tap()
    const { id } = await saving.promise
    await button(page, 'Close pool').tap()
    await page.locator('.pane-account').tap()
    await button(page, 'Edit Night').tap()
    await page.getByLabel('Name').fill('Kept')
    await f.push({ id })
    await f.push(f.snapshot)
    await page.waitForTimeout(200)
    assert.equal(await page.getByLabel('Name').inputValue(), 'Kept')
  })

  mobile('a PC without pool support still offers its accounts', async f => {
    const { page } = f
    await open(f, 'claude-code')
    await page.locator('.pane-account').tap()
    await accountDialog(page).getByText('Personal').waitFor()
    assert.equal(await page.getByText('Account pools').count(), 0)
    assert.equal(await button(page, 'New pool').count(), 0)
  })

  mobile('an open pool editor waits while the PC offers no pools and never matches accounts by name', async f => {
    const { page } = f
    await openPools(f)
    await page.locator('.pane-account').tap()
    await button(page, 'New pool').tap()
    await page.getByLabel('Name').fill('Night')
    await page.getByLabel('Add account').selectOption({ label: 'Work' })
    const save = button(page, 'Save pool')
    const [launch] = f.snapshot.launch
    const catalog = launch.pools
    for (const [state, text] of [
      [{ pools: [], locked: true }, 'Your organisation turned account pools off.'],
      [undefined, 'Account pools are not available on the PC right now.'],
      [{ ...catalog, keys: { a: 'xa', b: 'xb', c: 'xc' } }, 'Remote was restarted on the PC. Close this and open it again.'],
    ]) {
      launch.pools = state
      await f.push(f.snapshot)
      await page.getByRole('status').filter({ hasText: text }).waitFor()
      assert.ok(await save.isDisabled())
      await button(page, 'Remove Work').waitFor()
      assert.equal(await page.getByText('No longer available').count(), 0)
      launch.pools = catalog
      await f.push(f.snapshot)
      await page.getByText(text).waitFor({ state: 'detached' })
    }
    await save.tap()
    await accountDialog(page).waitFor({ state: 'detached' })
    assert.deepEqual(changes(f).map(q => q.members), [['a']])
  })

  mobile('a pool can be edited again right after a save, before the next inventory', async f => {
    const { page } = f
    await openPools(f)
    const launch = structuredClone(f.snapshot.launch)
    Object.assign(launch[0].pools.pools[0], { revision: 'v5', threshold: 75 })
    f.respond = q => q.op === 'pool.save' ? { launch } : {}
    await page.locator('.pane-account').tap()
    await button(page, 'Edit Rotation').tap()
    await page.getByLabel('5-hour threshold').fill('75')
    await button(page, 'Save pool').tap()
    await accountDialog(page).waitFor({ state: 'detached' })
    await page.locator('.pane-account').tap()
    await button(page, 'Edit Rotation').tap()
    assert.equal(await page.getByLabel('5-hour threshold').inputValue(), '75')
    await button(page, 'Delete').tap()
    await button(page, 'Delete pool').tap()
    await accountDialog(page).waitFor({ state: 'detached' })
    assert.deepEqual(changes(f).at(-1), { op: 'pool.delete', pool: 'p1', poolRevision: 'v5' })
  })
}
