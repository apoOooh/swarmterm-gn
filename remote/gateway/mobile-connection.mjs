// The phone finds a dead connection, recovers by itself and never presents
// an old view as live.
import assert from 'node:assert/strict'
import { standalone } from './mobile-pwa.mjs'
import { inventory } from './mobile-fixture.mjs'

const button = (page, name) => page.getByRole('button', { name, exact: true })
const foreground = (page) => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
const sent = (f, op) => f.requests.filter((q) => q.op === op)

async function chat(page) {
  await page.getByText('Remote access', { exact: true }).click()
  await page.getByText('All tests passed.').waitFor()
}

export function registerConnection(mobile) {
  const files = inventory()
  Object.assign(files.workspaces[0].panes[1], { files: true, slash: 'ready' })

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
    await other.getByText(/will disconnect the other tab or phone/).waitFor()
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

  mobile('connection treats a duplicated tab as another one, but not a reload', async (f) => {
    const { page } = f
    await chat(page)
    const tab = await page.evaluate(() => sessionStorage.getItem('tab'))
    // Browsers copy the session storage into a duplicate.
    const copy = await page.context().newPage()
    await copy.addInitScript((id) => {
      if (!sessionStorage.getItem('tab')) sessionStorage.setItem('tab', id)
    }, tab)
    await copy.goto(page.url())
    await copy.getByText('In use elsewhere').waitFor()
    assert.notEqual(await copy.evaluate(() => sessionStorage.getItem('tab')), tab)
    assert.equal(await page.getByText('All tests passed.').count(), 1)
    await copy.close()
    await page.reload()
    await page.getByText('Remote access', { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => sessionStorage.getItem('tab')), tab)
  }, { fast: true })

  mobile('connection survives a browser key that does not answer for a while', async (f) => {
    const { page } = f
    await chat(page)
    await page.getByLabel('Message codex').fill('Still here')
    await page.evaluate(() => {
      const open = IDBFactory.prototype.open
      IDBFactory.prototype.open = () => ({})
      setTimeout(() => { IDBFactory.prototype.open = open }, 5500)
    })
    f.disconnect()
    await page.getByText(/Cannot read this browser/).waitFor({ timeout: 8000 })
    assert.equal(await page.getByLabel('Unsent draft').inputValue(), 'Still here')
    await page.getByText('All tests passed.').waitFor({ timeout: 12000 })
    assert.equal(await page.getByLabel('Message codex').inputValue(), 'Still here')
  }, { fast: true })

  mobile('connection waits longer for an answer while a large reply is on its way', async (f) => {
    const { page } = f
    await chat(page)
    f.respond = (q) => q.op === 'thread.get' ? undefined : {}
    await button(page, 'Earlier messages').click()
    for (let i = 0; i < 50 && !sent(f, 'thread.get').length; i++) await page.waitForTimeout(50)
    f.rewrite = () => ''
    await foreground(page)
    await page.waitForTimeout(6000)
    assert.equal(await page.getByText('All tests passed.').count(), 1)
    f.rewrite = undefined
    await page.getByText(/Connection lost/).waitFor({ timeout: 6000 })
  })

  mobile('connection reports the first cause of an outage and the attempts since', async (f) => {
    const { page } = f
    await chat(page)
    f.rejectPair = true
    f.disconnect(4008)
    await page.waitForTimeout(4000)
    f.rejectPair = false
    await page.getByText('All tests passed.').waitFor({ timeout: 8000 })
    const [report, ...more] = f.events.filter((e) => e.event === 'phone_closed')
    assert.equal(report.code, 4008)
    assert.ok(report.attempts >= 3, String(report.attempts))
    assert.deepEqual(more, [])
  }, { fast: true })

  mobile('connection reads a slow browser key after a reload instead of asking to pair again', async (f) => {
    const { page } = f
    await chat(page)
    await page.addInitScript(() => {
      const open = IDBFactory.prototype.open
      let calls = 0
      // The home page finds the key, the chat's first read gets no answer.
      IDBFactory.prototype.open = function (...args) { return ++calls === 2 ? {} : open.apply(this, args) }
    })
    await page.reload()
    await page.getByText(/Cannot read this browser/).waitFor({ timeout: 8000 })
    await page.getByText('Remote access', { exact: true }).waitFor({ timeout: 8000 })
  }, { fast: true })

  async function displaced(f) {
    const { page } = f
    await chat(page)
    const other = await page.context().newPage()
    await other.goto(page.url())
    await button(other, 'Use here').click()
    await other.getByText('Remote access', { exact: true }).waitFor()
    await page.getByText('In use elsewhere').waitFor()
    return page
  }

  mobile('connection still takes over when the key is read only at the second attempt', async (f) => {
    const page = await displaced(f)
    await page.evaluate(() => {
      const { get } = IDBObjectStore.prototype
      IDBObjectStore.prototype.get = () => {
        IDBObjectStore.prototype.get = get
        throw new DOMException('Busy')
      }
    })
    await button(page, 'Use here').click()
    await page.getByText('All tests passed.').waitFor({ timeout: 6000 })
  }, { fast: true })

  mobile('connection names an expired pairing code instead of a lost key', async (f) => {
    const page = await displaced(f)
    await page.goto('about:blank')
    await f.retryPair()
    await page.getByText('In use elsewhere').waitFor()
    await page.evaluate(() => sessionStorage.setItem('invitationExpires', '1'))
    await button(page, 'Use here').click()
    await page.getByText(/Link expired or invalid/).waitFor()
    assert.equal(await page.getByText(/revoke this phone/i).count(), 0)
  }, { fast: true })

  mobile('connection keeps an idle PC behind an old gateway while a search takes long', async (f) => {
    const { page } = f
    await chat(page)
    f.respond = () => undefined
    await page.getByLabel('Message codex').fill('@long')
    for (let i = 0; i < 50 && !sent(f, 'file.search').length; i++) await page.waitForTimeout(50)
    await page.waitForTimeout(11500)
    assert.equal(f.connections, 1)
    assert.equal(await page.getByText('All tests passed.').count(), 1)
  }, {
    snapshot: files, rewrite: (text) => text.startsWith('{"kind":"joined"') ? '{"kind":"joined"}' : text,
  })

  mobile('connection finds a dead network behind a gateway without heartbeats', async (f) => {
    const { page } = f
    await chat(page)
    f.cut()
    f.rewrite = undefined
    await page.getByLabel('Message codex').fill('Lost')
    await button(page, 'Send').tap()
    await page.clock.fastForward(46000)
    await page.getByText('All tests passed.').waitFor()
    assert.equal(f.connections, 2)
  }, {
    fast: true, beforePair: (page) => page.clock.install(),
    rewrite: (text) => text.startsWith('{"kind":"joined"') ? '{"kind":"joined"}' : text,
  })

  for (const ios of [false, true]) {
    mobile('installed app recovers idle SSO on wake and returns to chat (' + (ios ? 'iPhone' : 'Android') + ')', async f => {
      const { page } = f
      await chat(page)
      let logins = 0
      page.on('request', r => { if (new URL(r.url()).pathname === '/auth/login') logins++ })
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      f.expired = f.idleExpired = true
      f.disconnect(4007)
      await page.getByText(/Session expired/).waitFor()
      assert.equal(logins, 0)
      await page.evaluate(() => { delete document.visibilityState })
      const login = page.waitForRequest('**/auth/login', { timeout: 5000 })
      await Promise.all([login, foreground(page)])
      await page.getByText('All tests passed.').waitFor({ timeout: 8000 })
      assert.equal(logins, 1)
    }, { fast: true, beforePair: page => standalone(page, ios) })
  }

  for (const draft of [true, false]) {
    mobile('installed app stays put on wake with ' + (draft ? 'an unsent draft' : 'a plain 401'), async f => {
      const { page } = f
      await chat(page)
      if (draft) await page.getByLabel('Message codex').fill('Still here')
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
      f.expired = true
      f.idleExpired = draft
      f.disconnect(4007)
      await page.getByText(/Session expired/).waitFor()
      const poll = page.waitForResponse('**/api/devices')
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
      await poll
      await page.waitForResponse('**/api/devices')
      if (draft) assert.equal(await page.getByLabel('Unsent draft').inputValue(), 'Still here')
      assert.equal(f.expired, true)
    }, { fast: true, beforePair: page => standalone(page) })
  }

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
    for (let i = 0; i < 50 && !request; i++) await page.waitForTimeout(50)
    await page.clock.fastForward(46000)
    await page.getByRole('status').filter({ hasText: /Delivery unknown/ }).waitFor()
    await page.getByRole('img', { name: 'Delivery unknown' }).waitFor()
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
