// The phone finds a dead connection, recovers by itself and never presents
// an old view as live.
import assert from 'node:assert/strict'
import { inventory } from './mobile-fixture.mjs'

const button = (page, name) => page.getByRole('button', { name, exact: true })
const foreground = (page) => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
const sent = (f, op) => f.requests.filter((q) => q.op === op)

async function chat(page) {
  await page.getByText('Remote access', { exact: true }).click()
  await page.getByText('All tests passed.').waitFor()
}

export function registerConnection(mobile) {
  mobile('connection notices a dead network and takes its own place back', async (f) => {
    const { page } = f
    await chat(page)
    await page.getByLabel('Message codex').fill('Keep this')
    f.cut()
    // The gateway still holds the dead socket. Only the same tab may replace it.
    await page.getByText(/Connection lost/).waitFor({ timeout: 20000 })
    await page.getByText('All tests passed.').waitFor({ timeout: 5000 })
    assert.equal(f.connections, 2)
    assert.equal(await page.getByLabel('Message codex').inputValue(), 'Keep this')
  }, { fast: true })

  mobile('connection checks the socket within seconds of returning to the app', async (f) => {
    const { page } = f
    await chat(page)
    f.cut()
    await foreground(page)
    await page.waitForFunction(() => !document.querySelector('.thread'), undefined, { timeout: 5500 })
    await page.getByText('All tests passed.').waitFor({ timeout: 5000 })
    assert.equal(f.connections, 2)
  }, { fast: true })

  mobile('connection stays up while nothing happens', async (f) => {
    const { page } = f
    await chat(page)
    await page.waitForTimeout(25000)
    assert.equal(f.connections, 1)
    assert.equal(await page.getByText('All tests passed.').count(), 1)
  })

  mobile('connection recovers from a short drop without a tap', async (f) => {
    const { page } = f
    await chat(page)
    f.disconnect()
    await page.getByText(/Connection lost|Connecting to PC/).first().waitFor()
    await page.getByText('All tests passed.').waitFor({ timeout: 3000 })
  }, { fast: true })

  mobile('connection moves to another tab only on request and never bounces back', async (f) => {
    const { page } = f
    await chat(page)
    const other = await page.context().newPage()
    await other.goto(page.url())
    await other.getByText('In use elsewhere').waitFor()
    await other.waitForTimeout(3000)
    assert.equal(await page.getByText('All tests passed.').count(), 1)
    await button(other, 'Use here').click()
    await other.getByText('Remote access', { exact: true }).waitFor()
    await page.getByText(/opened in another tab/).waitFor()
    await foreground(page)
    await page.waitForTimeout(3000)
    assert.equal(f.connections, 3)
    assert.equal(await page.locator('.thread').count(), 0)
    await button(page, 'Use here').click()
    await page.getByText('All tests passed.').waitFor()
    await other.getByText(/opened in another tab/).waitFor()
  }, { fast: true })

  mobile('connection says when the session expired and restores the chat after sign-in', async (f) => {
    const { page } = f
    await chat(page)
    await page.getByLabel('Message codex').fill('Still here')
    f.expired = true
    f.disconnect(4007)
    await page.getByText(/Session expired/).waitFor()
    await page.getByText('Signed out').waitFor()
    assert.equal(await page.getByLabel('Unsent draft').inputValue(), 'Still here')
    f.expired = false
    await foreground(page)
    await page.getByText('All tests passed.').waitFor({ timeout: 4000 })
    assert.equal(await page.getByLabel('Message codex').inputValue(), 'Still here')
  }, { fast: true })

  mobile('connection fails an unanswered message alone', async (f) => {
    const { page } = f
    await chat(page)
    let request
    f.respond = (q) => { if (q.op === 'prompt.send') request = q; else return {} }
    await page.getByLabel('Message codex').fill('Unconfirmed')
    await button(page, 'Send').tap()
    await page.waitForFunction(() => document.querySelector('.composer textarea')?.disabled !== undefined)
    for (let i = 0; i < 50 && !request; i++) await page.waitForTimeout(50)
    await page.clock.fastForward(46000)
    await page.getByText(/Delivery unknown/).waitFor()
    await f.push({ id: request.id })
    await page.waitForTimeout(500)
    assert.equal(f.connections, 1)
    assert.equal(sent(f, 'prompt.send').length, 1)
    assert.equal(await page.getByText('All tests passed.').count(), 1)
  }, { beforePair: (page) => page.clock.install() })

  mobile('connection warns when the PC stops responding behind a healthy gateway', async (f) => {
    const { page } = f
    await chat(page)
    f.rewrite = (text) => text.startsWith('{"kind":"pong"') ? '{"kind":"pong","quiet":30000}' : text
    await foreground(page)
    await page.getByText(/not responding/).waitFor()
    f.rewrite = undefined
    await foreground(page)
    await page.getByText(/not responding/).waitFor({ state: 'detached' })
    assert.equal(f.connections, 1)
  })

  const files = inventory()
  Object.assign(files.workspaces[0].panes[1], { files: true, slash: 'ready' })
  mobile('connection carries one file search at a time and ends on the latest text', async (f) => {
    const { page } = f
    await chat(page)
    let open = 0, most = 0
    f.respond = async (q) => {
      if (q.op !== 'file.search') return {}
      most = Math.max(most, ++open)
      setTimeout(() => {
        open--
        void f.push({ id: q.id, matches: [{ path: 'found/' + q.text, directory: false }] })
      }, 1000)
    }
    const field = page.getByLabel('Message codex')
    await field.focus()
    await field.pressSequentially('@connection', { delay: 220 })
    await button(page, 'found/connection').waitFor()
    assert.equal(most, 1)
    assert.ok(sent(f, 'file.search').length <= 5)
    assert.equal(f.connections, 1)
  }, { snapshot: files })
}
