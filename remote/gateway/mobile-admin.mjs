import assert from 'node:assert/strict'
import { inventory } from './mobile-fixture.mjs'

const button = (page, name) => page.getByRole('button', { name, exact: true })
const request = {
  handle: 'one', label: 'test-box', target: 'someone@box.example', fingerprint: 'SHA256:' + 'k'.repeat(43),
  reason: '<b>install</b> nginx', pane: 'Work · Pane 1', idleMinutes: 120, attempts: 3,
}
const password = ' made up pässword '
function paired(admin) {
  return { snapshot: { ...inventory(), admin }, fast: true, respond: () => ({}) }
}

export function registerAdmin(mobile) {
  mobile('administrator notification opens only current PC information without taking action', async f => {
    const { page } = f
    const pc = f.pairingLink.split('#pair=')[1].split('.')[0]
    const input = '#admin=' + pc + ':' + '1'.repeat(64)
    await page.getByLabel('Admin request').waitFor()
    await page.evaluate(hash => { location.hash = hash }, input)
    await page.getByText('Review the current administrator request on this PC.').waitFor()
    await page.getByLabel('Admin request').waitFor()
    await f.push({ ...inventory(), event: 'workspace.changed', adminWait: '2'.repeat(64),
      admin: { request: { ...request, handle: 'new', label: 'replacement-box' } } })
    await page.getByText('An agent asks for root on replacement-box').waitFor()
    await page.evaluate(hash => { location.hash = hash }, input)
    await page.getByText(/A different request is now pending/).waitFor()
    await f.push({ ...inventory(), event: 'workspace.changed' })
    await page.getByLabel('Admin request').waitFor({ state: 'hidden' })
    await page.evaluate(hash => { location.hash = hash }, input)
    await page.getByText('This administrator request is no longer pending.').waitFor()
    assert.deepEqual(f.requests.filter(q => q.op.startsWith('admin.')), [])
  }, paired({ request }))

  mobile('admin request shows its details and sends the password once', async f => {
    const { page } = f
    const card = page.getByLabel('Admin request')
    await card.getByText('someone@box.example').waitFor()
    // Agent text stays text.
    await card.getByText('<b>install</b> nginx').waitFor()
    await card.getByText('Written by the agent, not checked').waitFor()
    await card.getByText(/after 2 hours without use/).waitFor()
    const field = card.getByLabel('sudo password')
    assert.equal(await field.getAttribute('type'), 'password')
    await button(page, 'Open root session').tap()
    await card.getByText('Enter the password.').waitFor()
    assert.ok(!f.requests.some(q => q.op.startsWith('admin.')))
    await field.fill(password)
    await button(page, 'Open root session').tap()
    await f.untilRequest(rows => rows.some(q => q.op === 'admin.answer'))
    assert.equal(await field.inputValue(), '')
    const sent = f.requests.filter(q => q.op === 'admin.answer')
    assert.deepEqual(sent.map(q => q.admin), [{ handle: 'one', password }])
    // Nothing of it stays in the page or in its storage.
    assert.ok(!await page.evaluate(text => (document.documentElement.outerHTML + JSON.stringify([
      { ...localStorage }, { ...sessionStorage }, history.state, location.href,
    ])).includes(text), 'pässword'))
    await f.push({ ...inventory(), event: 'workspace.changed', admin: { request: { ...request, handle: undefined, deny: 'no' } } })
    await card.getByText('Opening the session…').waitFor()
    await button(page, 'Deny').tap()
    await f.untilRequest(rows => rows.some(q => q.op === 'admin.deny'))
    assert.deepEqual(f.requests.at(-1).admin, { handle: 'no' })
    await f.push({ ...inventory(), event: 'workspace.changed',
      admin: { request: { ...request, handle: 'two', attempts: 2, problem: 'Wrong password.' } } })
    await card.getByText('Wrong password. 2 attempts left.').waitFor()
    await field.fill('typed')
    // Another request must not inherit what was typed for this one.
    await f.push({ ...inventory(), event: 'workspace.changed', admin: { request: { ...request, handle: 'three', label: 'other-box' } } })
    await page.getByText('An agent asks for root on other-box').waitFor()
    assert.equal(await field.inputValue(), '')
    // An older desktop names no handle for Deny alone.
    await button(page, 'Deny').tap()
    await f.untilRequest(rows => rows.filter(q => q.op === 'admin.deny').length === 2)
    assert.deepEqual(f.requests.at(-1).admin, { handle: 'three' })
    await f.push({ ...inventory(), event: 'workspace.changed', admin: { outcome: { id: 'o', text: 'other-box: Admin request denied.' } } })
    await page.getByText('other-box: Admin request denied.').waitFor()
    assert.equal(await card.count(), 0)
  }, paired({ request }))

  mobile('deny works while the answer is still on its way', async f => {
    const { page } = f
    await page.getByLabel('sudo password').fill('typed')
    await button(page, 'Open root session').tap()
    await f.untilRequest(rows => rows.some(q => q.op === 'admin.answer'))
    assert.ok(await button(page, 'Open root session').isDisabled())
    await button(page, 'Deny').tap()
    await f.untilRequest(rows => rows.some(q => q.op === 'admin.deny'))
    assert.deepEqual(f.requests.at(-1).admin, { handle: 'no' })
  }, { ...paired({ request: { ...request, deny: 'no' } }),
    respond: q => q.op === 'admin.answer' ? undefined : {} })

  mobile('admin password is cleared when the page is hidden', async ({ page }) => {
    const field = page.getByLabel('sudo password')
    await field.fill('typed')
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    assert.equal(await field.inputValue(), '')
  }, paired({ request }))

  mobile('open admin session stays visible and ends on request', async f => {
    const { page } = f
    await page.getByText('Root session open · test-box').waitFor()
    await page.getByText('2 commands').waitFor()
    await button(page, 'End now').tap()
    await f.untilRequest(rows => rows.some(q => q.op === 'admin.end'))
    assert.deepEqual(f.requests.at(-1).admin, { handle: 'session' })
  }, paired({ session: { handle: 'session', label: 'test-box', target: 'someone@box.example', pane: 'Work · Pane 1',
    idleMinutes: 120, jobs: 2 } }))
}
