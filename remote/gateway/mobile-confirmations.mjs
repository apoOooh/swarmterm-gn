import assert from 'node:assert/strict'
import { history, inventory } from './mobile-fixture.mjs'

const button = (root, name) => root.getByRole('button', { name, exact: true })
export const confirmation = (page, name) => page.getByRole('dialog', { name, exact: true })
const writes = (f) => f.requests.filter((q) => q.op !== 'watch')
const detached = (dialog) => dialog.waitFor({ state: 'detached' })
const focused = (control) => control.evaluate((el) => document.activeElement === el)

async function working(f) {
  const { page } = f
  await page.getByText('Remote access', { exact: true }).click()
  await page.getByText('All tests passed.').waitFor()
  const pane = f.snapshot.workspaces[0].panes[1]
  Object.assign(pane, { status: 'working', action: 'first' })
  await f.push(f.snapshot)
  await button(page, 'Interrupt agent').waitFor()
  return pane
}

export function registerConfirmations(mobile) {
  mobile('interrupt confirmation protects the running task and keeps steering immediate', async (f) => {
    const { page } = f
    await working(f)
    const draft = page.getByLabel('Message codex')
    await draft.fill('Keep this draft')
    const stop = button(page, 'Interrupt agent')
    await stop.tap()
    const dialog = confirmation(page, 'Interrupt agent?')
    await dialog.waitFor()
    assert.equal(writes(f).length, 0)
    await button(dialog, 'Cancel').tap()
    assert.equal(await draft.inputValue(), 'Keep this draft')
    await button(page, 'Send').tap()
    await page.waitForFunction(() => document.querySelector('.composer textarea').value === '')
    assert.deepEqual(writes(f).map((q) => [q.op, q.text, q.action]),
      [['prompt.send', 'Keep this draft', 'first']])
  })

  mobile('interrupt confirmation has a red square at all widths, safe focus and keyboard or touch dismissal', async (f) => {
    const { page } = f
    await working(f)
    const stop = button(page, 'Interrupt agent')
    const dialog = confirmation(page, 'Interrupt agent?')
    const cancel = button(dialog, 'Cancel')
    const draft = page.getByLabel('Message codex')
    for (const [width, height] of [[1100, 740], [390, 844], [320, 304]]) {
      await page.setViewportSize({ width, height })
      await draft.fill('Still here')
      assert.equal(await stop.getAttribute('title'), 'Interrupt agent')
      assert.equal(await stop.textContent(), '')
      assert.ok(await stop.evaluate((el) => {
        const { width, height } = el.getBoundingClientRect()
        const [r, g, b] = getComputedStyle(el.querySelector('svg')).fill.match(/\d+/g).map(Number)
        return width === 44 && height >= 44 && r > 220 && g < 120 && b < 120
      }))
      await stop.tap()
      assert.ok(await focused(cancel))
      assert.ok(await dialog.evaluate((el) => {
        const box = el.getBoundingClientRect()
        return el.matches(':modal') && el.scrollWidth <= el.clientWidth &&
          box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight &&
          [...el.querySelectorAll('button')].every((b) => b.offsetHeight >= 44 && b.offsetWidth >= 44)
      }))
      assert.equal(await dialog.locator('#confirm-target').textContent(),
        'Remote access · ' + f.snapshot.workspaces[0].name)
      if (width === 1100) {
        await page.keyboard.press('Tab')
        assert.ok(await focused(button(dialog, 'Interrupt')))
        await page.keyboard.press('Escape')
      } else if (width === 390) await page.keyboard.press('Enter')
      else await page.touchscreen.tap(3, 3)
      await detached(dialog)
      assert.ok(await focused(stop))
      assert.equal(await draft.inputValue(), 'Still here')
    }
    // The native dialog also receives cancel requests from Android Back.
    await stop.tap()
    await dialog.evaluate((el) => el.dispatchEvent(new Event('cancel', { cancelable: true })))
    await detached(dialog)
    assert.equal(writes(f).length, 0)
  })

  mobile('pane confirmations survive sibling activity and title updates but not a changed last-pane warning', async (f) => {
    const { page } = f
    const pane = await working(f)
    const workspace = f.snapshot.workspaces[0]
    const sibling = workspace.panes[0]
    const interrupt = confirmation(page, 'Interrupt agent?')
    await button(page, 'Interrupt agent').tap()
    await interrupt.waitFor()
    // Let a later watch prove each inventory has reached the browser.
    async function update(text) {
      await f.push(f.snapshot)
      await f.push({ id: 'content', target: 'w/p', generation: 'g1', ...history(text, text) })
      await page.getByText(text, { exact: true }).waitFor()
    }
    Object.assign(sibling, { status: 'working', action: 'other-task' })
    await update('Sibling started')
    assert.ok(await interrupt.isVisible())
    pane.name = 'Resolved title'
    await update('Title resolved')
    assert.ok(await interrupt.isVisible())
    f.respond = () => ({ note: 'Interrupted once' })
    await button(interrupt, 'Interrupt').tap()
    await page.getByText('Interrupted once').waitFor()
    const close = confirmation(page, 'Close pane?')
    await button(page, 'Show session controls').tap()
    await button(page, 'Close pane').tap()
    await close.waitFor()
    Object.assign(sibling, { status: 'idle', action: undefined })
    await update('Sibling finished')
    assert.ok(await close.isVisible())
    workspace.panes.shift()
    await f.push(f.snapshot)
    await detached(close)
    assert.deepEqual(writes(f).map((q) => [q.op, q.paneId, q.generation, q.action]),
      [['agent.interrupt', 'p', 'g1', 'first']])
  })

  mobile('interrupt confirmation cannot follow a restarted task, a replaced session or a disconnect', async (f) => {
    const { page } = f
    const pane = await working(f)
    const stop = button(page, 'Interrupt agent')
    const dialog = confirmation(page, 'Interrupt agent?')
    await stop.tap()
    await f.push(f.snapshot)
    await f.push({ id: 'content', target: 'w/p', generation: 'g1', ...history('Still working', 'tail') })
    await page.getByText('Still working').waitFor()
    assert.ok(await dialog.isVisible())
    pane.action = 'second'
    await f.push(f.snapshot)
    await detached(dialog)
    await stop.tap()
    await dialog.waitFor()
    await f.push(inventory())
    await f.push(f.snapshot)
    await detached(dialog)
    await stop.tap()
    pane.generation = 'next'
    await f.push(f.snapshot)
    await detached(dialog)
    await page.getByText(/Session changed/).waitFor()
    await stop.tap()
    await dialog.waitFor()
    f.disconnect()
    await page.getByText(/Connecting to PC/).waitFor()
    await detached(dialog)
    assert.equal(writes(f).length, 0)
  })

  mobile('pane close confirmation pins its action, preserves drafts and consumes approval only once', async (f) => {
    const { page } = f
    const pane = await working(f)
    const field = page.getByLabel('Message codex')
    const close = button(page, 'Close pane')
    const dialog = confirmation(page, 'Close pane?')
    await field.fill('Save me')
    await button(page, 'Show session controls').tap()
    await close.tap()
    await button(dialog, 'Cancel').tap()
    assert.equal(await field.inputValue(), 'Save me')
    assert.ok(await focused(button(page, 'Show session controls')))
    await button(page, 'Show session controls').tap()
    await close.tap()
    pane.action = 'new-task'
    await f.push(f.snapshot)
    await detached(dialog)
    assert.equal(writes(f).length, 0)
    const sent = Promise.withResolvers()
    f.respond = (q) => sent.resolve(q)
    await button(page, 'Show session controls').tap()
    await close.tap()
    await button(dialog, 'Close pane').evaluate((el) => { el.click(); el.click() })
    const { id, ...request } = await sent.promise
    assert.deepEqual(request, {
      op: 'pane.close', workspaceId: 'w', paneId: 'p', generation: 'g1', action: 'new-task', lastPane: false,
    })
    await button(page, 'Show session controls').tap()
    for (const name of ['Interrupt agent', 'Close pane', 'Back to workspaces', 'Send'])
      assert.ok(await button(page, name).isDisabled())
    await f.push({ id, note: 'Closed once' })
    await page.getByRole('searchbox').waitFor()
    assert.equal(writes(f).length, 1)
  })

  mobile('pane close confirmation warns that closing the last pane closes the workspace', async (f) => {
    const { page } = f
    await working(f)
    const workspace = f.snapshot.workspaces[0]
    workspace.panes.shift()
    workspace.name = 'Single pane'
    await f.push(f.snapshot)
    await page.locator('.session-workspace').filter({ hasText: 'Single pane' }).waitFor({ state: 'attached' })
    await button(page, 'Show session controls').tap()
    await button(page, 'Close pane').tap()
    const dialog = confirmation(page, 'Close pane?')
    await dialog.getByText(/last pane.*closes the workspace/).waitFor()
    await button(dialog, 'Cancel').tap()
    assert.equal(writes(f).length, 0)
    await button(page, 'Show session controls').tap()
    await button(page, 'Close pane').tap()
    await button(dialog, 'Close pane').tap()
    await page.getByRole('searchbox').waitFor()
    assert.equal(writes(f)[0].lastPane, true)
  })

  mobile('workspace close confirmation includes filtered panes and expires on changes to them', async (f) => {
    const { page } = f
    const workspace = f.snapshot.workspaces[0]
    await page.getByRole('searchbox').fill('Remote access')
    assert.equal(await page.locator('button.row').count(), 1)
    await page.getByLabel(/^Workspace actions for /).tap()
    const dialog = confirmation(page, 'Close workspace?')
    for (const change of [
      () => { workspace.panes[0].generation = 'other-task' },
      () => { workspace.panes.push({ ...workspace.panes[0], id: 'new' }) },
      () => { workspace.name = 'Renamed' },
    ]) {
      await button(page, 'Close workspace').tap()
      await dialog.getByText('Close ' + workspace.panes.length + ' panes', { exact: false }).waitFor()
      change()
      await f.push(f.snapshot)
      await detached(dialog)
    }
    assert.equal(writes(f).length, 0)
  })

  mobile('workspace restore confirmation pins the exact saved snapshot', async (f) => {
    const { page } = f
    const restore = button(page, 'Restore workspace')
    const dialog = confirmation(page, 'Restore workspace?')
    await restore.tap()
    await dialog.waitFor()
    f.snapshot.workspaces[0].generation = 'replacement'
    await f.push({ ...f.snapshot, note: 'Inventory changed' })
    await page.getByText('Inventory changed').waitFor()
    assert.equal(await dialog.count(), 0)
    assert.equal(writes(f).length, 0)
    f.respond = () => ({ note: 'Restored snapshot' })
    await restore.tap()
    await button(dialog, 'Restore workspace').tap()
    await page.getByText('Restored snapshot').waitFor()
    assert.deepEqual(writes(f).map((q) => [q.op, q.workspaceId, q.generation]),
      [['workspace.restore', 'w', 'replacement']])
  }, { snapshot: inventory('saved', true) })

  mobile('saved session confirmation opens only the selected conversation after approval', async (f) => {
    const { page } = f
    await page.getByText('Remote access', { exact: true }).click()
    await button(page, 'Show session controls').click()
    await page.getByText('All tests passed.').waitFor()
    const resume = button(page, 'Resume')
    const dialog = confirmation(page, 'Resume session?')
    await resume.tap()
    await button(dialog, 'Cancel').tap()
    assert.equal(writes(f).length, 0)
    await button(page, 'Show session controls').tap()
    await resume.tap()
    await button(dialog, 'Resume on PC').tap()
    await page.getByRole('searchbox').waitFor()
    assert.deepEqual(writes(f).map((q) => [q.op, q.workspaceId, q.paneId]), [['session.resume', 'w', 'p']])
  }, { snapshot: inventory('saved', true) })

  mobile('recent session confirmation rechecks expiry after waiting for approval', async (f) => {
    const { page } = f
    f.respond = (q) => q.op === 'session.list'
      ? { recent: [{ id: 'preview', name: 'Archived chat', agent: 'codex', updatedAtMs: 42 }] }
      : history('First message', 'first')
    await page.getByRole('button', { name: /^Recent sessions for / }).tap()
    await page.getByText('Archived chat').tap()
    await button(page, 'Resume on PC').tap()
    const dialog = confirmation(page, 'Resume session?')
    await dialog.waitFor()
    await page.clock.setFixedTime(new Date(Date.now() + 180000))
    await button(dialog, 'Resume on PC').tap()
    await page.getByText(/Refresh recent sessions/).waitFor()
    assert.ok(!f.requests.some((q) => q.op === 'session.resume'))
  })

  mobile('leave confirmation protects parked drafts and only discards them after explicit approval', async (f) => {
    const { page } = f
    await working(f)
    const field = page.getByLabel('Message codex')
    await field.fill('Return to me')
    await button(page, 'Show session controls').tap()
    await button(page, 'Back to workspaces').tap()
    const leave = page.getByTitle('Back to PCs')
    const dialog = confirmation(page, 'Discard local drafts and leave?')
    await leave.tap()
    await dialog.getByText(/Remote access/).waitFor()
    await button(dialog, 'Cancel').tap()
    await page.getByText('Remote access', { exact: true }).tap()
    assert.equal(await field.inputValue(), 'Return to me')
    await button(page, 'Show session controls').click()
    await button(page, 'Back to workspaces').tap()
    await leave.tap()
    await button(dialog, 'Discard and leave').tap()
    await button(page, 'Connect').tap()
    await page.getByText('Remote access', { exact: true }).tap()
    assert.equal(await field.inputValue(), '')
    assert.equal(writes(f).length, 0)
  })

  mobile('access confirmation targets this PC, blocks duplicate revoke and expires on lost access', async (f) => {
    const { page } = f
    await page.clock.install()
    await page.getByTitle('Back to PCs').tap()
    await page.getByText('Manage access').tap()
    const pc = await page.locator('.device h2').textContent()
    const revoke = button(page, 'Revoke PC')
    const dialog = confirmation(page, 'Disconnect all phones?')
    const posts = []
    const gate = Promise.withResolvers()
    await page.route('**/api/revoke', async (route) => {
      posts.push('PC · ' + route.request().postDataJSON().id.slice(0, 8))
      await gate.promise
      await route.fulfill({ status: 403 })
    })
    try {
      await revoke.tap()
      assert.equal(await dialog.locator('#confirm-target').textContent(), pc)
      await button(dialog, 'Cancel').tap()
      assert.equal(posts.length, 0)
      await revoke.tap()
      const request = page.waitForRequest('**/api/revoke')
      await button(dialog, 'Revoke PC').evaluate((el) => { el.click(); el.click() })
      await request
      assert.ok(await button(page, 'Sign out').isDisabled())
    } finally {
      gate.resolve()
    }
    await page.getByText('Sign in again', { exact: true }).waitFor()
    assert.deepEqual(posts, [pc])
    await page.getByText('Manage access').tap()
    await revoke.tap()
    await dialog.waitFor()
    f.expired = true
    await page.clock.fastForward(6000)
    await page.getByRole('alert').filter({ hasText: 'Session ended. Sign in to continue.' }).waitFor()
    await button(page, 'Sign in').waitFor()
    await detached(dialog)
    assert.deepEqual(posts, [pc])
  })

  mobile('forget confirmation retains the browser key on cancel and removes it on approval', async (f) => {
    const { page } = f
    const dialog = confirmation(page, 'Unpair this browser?')
    for (const action of ['Cancel', 'Unpair browser']) {
      await page.getByTitle('Back to PCs').tap()
      await page.getByText('Manage access').tap()
      await button(page, 'Unpair browser').tap()
      await button(dialog, action).tap()
      if (action === 'Cancel') {
        await button(page, 'Connect').tap()
        await page.getByText('Remote access', { exact: true }).waitFor()
      }
    }
    await page.getByText(/scan its QR code/).waitFor()
    assert.equal(f.connections, 2)
  })
}
