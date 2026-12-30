import assert from 'node:assert/strict'

const button = (page, name) => page.getByRole('button', { name, exact: true })

// A push manager that never talks to a push service.
export async function fakePush(page) {
  await page.addInitScript(() => {
    const registrations = new Map()
    const state = window.fakePush = {
      asked: 0, updates: [], answer: 'granted', permission: 'default',
      scopes: () => [...registrations.keys()],
    }
    class FakeNotification {
      static get permission() { return state.permission }
      static async requestPermission() {
        state.asked++
        return state.permission = state.answer
      }
    }
    window.Notification = FakeNotification
    window.PushManager = class {}
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: Object.assign(new EventTarget(), {
      getRegistration: async (scope) => registrations.get(scope) ?? state.wider,
      async register(script, { scope }) {
        if (script !== '/sw.js') throw Error('Unexpected script')
        let current = null
        const registration = registrations.get(scope) ?? {
          scope: new URL(scope, location.href).href,
          update: async () => { state.updates.push(scope); throw Error('Offline') },
          active: Object.assign(new EventTarget(), { state: 'activated' }),
          unregister: async () => registrations.delete(scope),
          pushManager: {
            getSubscription: async () => current,
            async subscribe({ userVisibleOnly, applicationServerKey }) {
              if (!userVisibleOnly || applicationServerKey.length !== 65) throw Error('Bad options')
              return current = {
                endpoint: 'https://fcm.googleapis.com/fcm/send' + scope + Math.random().toString(36).slice(2),
                options: { applicationServerKey: applicationServerKey.buffer },
                unsubscribe: async () => { current = null; return true },
              }
            },
          },
        }
        registrations.set(scope, registration)
        return registration
      },
    }) })
  })
  await page.reload()
}

// An offline PC keeps the page on the list of computers, where Settings works too.
async function stayOnList(page) {
  const id = await page.evaluate(() => localStorage.getItem('pc'))
  const json = [{ id, online: false, seen: Date.now() }]
  // A reload can cancel a poll that is still on its way.
  await page.route('**/api/devices', (route) => route.fulfill({ json }).catch(() => {}))
}

export function registerPush(mobile) {
  mobile('chat opens when browser blocks service worker access', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true, get() { throw new DOMException('Denied', 'SecurityError') },
    }))
    await page.reload()
    await page.getByText('Remote access', { exact: true }).tap()
    await page.getByText('All tests passed.').waitFor()
  })

  mobile('a connected phone dismisses only the resolved wait when desktop state changes', async f => {
    const { page } = f
    await fakePush(page)
    await page.getByText('Remote access', { exact: true }).waitFor()
    const pc = f.pairingLink.split('#pair=')[1].split('.')[0]
    const first = '1'.repeat(64), next = '2'.repeat(64)
    await page.evaluate(async ({ pc, first, next }) => {
      window.fakePush.permission = 'granted'
      window.fakePush.closed = []
      const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/notify/waiting/' })
      reg.getNotifications = async () => [first, next].map(wait => ({
        tag: 'waiting:' + pc + ':' + wait, data: { pc, wait },
        close: () => window.fakePush.closed.push(wait),
      }))
    }, { pc, first, next })
    const respond = f.respond
    f.respond = q => q.op === 'notices.check'
      ? { settled: { ...q.checks, waits: [first] } } : respond(q)
    await f.push({ ...f.snapshot, noticesRevision: 1 })
    await page.waitForFunction(() => window.fakePush.closed.length)
    assert.deepEqual(await page.evaluate(() => window.fakePush.closed), [first])
    assert.deepEqual(f.requests.find(q => q.op === 'notices.check').checks, { pc, kind: 'waiting', waits: [first, next] })
  })

  mobile('Settings looks for a new worker in our own registrations only', async ({ page }) => {
    await fakePush(page)
    await page.evaluate(() => {
      const refuse = () => { window.fakePush.touched = true; throw Error('Not ours') }
      window.fakePush.wider = {
        scope: location.origin + '/', update: refuse, unregister: refuse, pushManager: { getSubscription: refuse },
      }
    })
    const card = page.locator('.rs-push')
    await button(page, 'Settings').tap()
    await card.getByLabel('An agent waits for an answer').tap()
    await card.getByText('On', { exact: true }).waitFor()
    await button(page, 'Close settings').tap()
    await page.evaluate(() => { window.fakePush.updates = [] })
    await button(page, 'Settings').tap()
    // A failed look changes nothing.
    await card.getByText('On', { exact: true }).waitFor()
    assert.deepEqual(await page.evaluate(() => [window.fakePush.updates, window.fakePush.scopes(), window.fakePush.touched]),
      [['/notify/waiting/'], ['/notify/waiting/'], undefined])
  }, { pushRequest: async () => new Response(null, { status: 201 }) })

  const sent = []
  const pushRequest = async (url) => {
    sent.push(new URL(url).pathname.split('/')[4])
    return new Response(null, { status: 201 })
  }
  mobile('notification names are opt-in, local and cleared when disabled', async f => {
    const { page } = f
    const notice = '1'.repeat(64)
    f.snapshot.workspaces[0].panes[1].notice = notice
    await fakePush(page)
    await page.getByText('Remote access', { exact: true }).waitFor()
    await button(page, 'Settings').tap()
    const card = page.locator('.rs-push')
    await card.getByLabel('An agent waits for an answer').tap()
    const details = card.getByLabel(/Save workspace and chat names/)
    await details.waitFor()
    assert.equal(await details.isChecked(), false)
    const waitForName = expected => page.waitForFunction(({ notice, expected }) => new Promise(resolve => {
      const db = indexedDB.open('remote-labels')
      db.onsuccess = () => {
        const row = db.result.transaction('labels').objectStore('labels').get(localStorage.getItem('pc'))
        row.onsuccess = () => resolve(expected ? row.result?.[notice]?.includes('Remote access') : row.result === undefined)
        db.result.close()
      }
    }), { notice, expected })
    await details.tap()
    await waitForName(true)
    await details.tap()
    await waitForName(false)
  }, { pushRequest })

  mobile('notifications start off, and ask only on a tap', async ({ page }) => {
    await fakePush(page)
    await button(page, 'Settings').tap()
    const card = page.locator('.rs-push')
    const waiting = card.getByLabel('An agent waits for an answer')
    const admin = card.getByLabel('An agent asks for administrator access')
    await card.getByText('Off', { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => window.fakePush.asked), 0)
    assert.deepEqual([await waiting.isChecked(), await admin.isChecked()], [false, false])
    await admin.tap()
    await card.getByText('On', { exact: true }).waitFor()
    assert.deepEqual([await waiting.isChecked(), await admin.isChecked()], [false, true])
    assert.deepEqual(await page.evaluate(() => window.fakePush.scopes()), ['/notify/admin/'])
    await button(page, 'Send test').tap()
    await card.getByText(/Test sent/).waitFor()
    assert.deepEqual(sent, ['admin'])
    await waiting.tap()
    await page.waitForFunction(() => window.fakePush.scopes().length === 2)
    await card.locator('input:not(:disabled)').first().waitFor()
    await admin.tap()
    await page.waitForFunction(() => window.fakePush.scopes().join() === '/notify/waiting/')
    await button(page, 'Close settings').tap()
  }, { pushRequest })

  mobile('a permission lost after installation shows the switch as off', async ({ page }) => {
    await fakePush(page)
    await button(page, 'Settings').tap()
    const card = page.locator('.rs-push')
    const waiting = card.getByLabel('An agent waits for an answer')
    await waiting.tap()
    await card.getByText('On', { exact: true }).waitFor()
    await button(page, 'Close settings').tap()
    await page.evaluate(() => { window.fakePush.permission = 'default' })
    await button(page, 'Settings').tap()
    await card.getByText('Off', { exact: true }).waitFor()
    assert.equal(await waiting.isChecked(), false)
    // Turning it on asks again and uses the subscription that is still there.
    await waiting.tap()
    await card.getByText('On', { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => window.fakePush.asked), 2)
    assert.deepEqual(await page.evaluate(() => window.fakePush.scopes()), ['/notify/waiting/'])
  }, { pushRequest })

  mobile('signing out removes the subscription while the session is still valid', async ({ page }) => {
    await stayOnList(page)
    await page.route('**/signed-out.html', (route) => route.fulfill({ body: 'Signed out' }))
    const posts = []
    await page.route('**/api/logout', (route) => {
      posts.push(['logout'])
      return route.fulfill({ json: {} })
    })
    await fakePush(page)
    await button(page, 'Settings').tap()
    await page.locator('.rs-push').getByLabel('An agent waits for an answer').tap()
    await page.locator('.rs-push').getByText('On', { exact: true }).waitFor()
    await button(page, 'Close settings').tap()
    page.on('request', (request) => {
      if (request.url().endsWith('/api/push/unsubscribe')) posts.push(['unsubscribe', Object.keys(request.postDataJSON())])
    })
    const removed = page.waitForResponse('**/api/push/unsubscribe')
    await button(page, 'Sign out').tap()
    await button(page.getByRole('dialog', { name: 'Sign out of Remote?' }), 'Sign out').tap()
    assert.equal((await removed).status(), 200)
    await page.getByText('Signed out').waitFor()
    assert.deepEqual(posts, [['unsubscribe', ['endpoint']], ['logout']])
  }, { pushRequest })

  mobile('unpairing ends the subscription even if the gateway does not answer', async ({ page }) => {
    await stayOnList(page)
    await page.route('**/api/push/unsubscribe', (route) => route.abort())
    await fakePush(page)
    await button(page, 'Settings').tap()
    const card = page.locator('.rs-push')
    const waiting = card.getByLabel('An agent waits for an answer')
    await waiting.tap()
    await card.getByText('On', { exact: true }).waitFor()
    // The switch must not claim to be off without the gateway's word.
    await waiting.tap()
    await card.getByText(/Could not change notifications/).waitFor()
    assert.equal(await waiting.isChecked(), true)
    await button(page, 'Close settings').tap()
    // Unpairing reloads the page and the fake with it.
    await page.evaluate(() => window.addEventListener('pagehide', () => {
      sessionStorage.setItem('ended', JSON.stringify(window.fakePush.scopes()))
    }))
    await page.getByText('Manage access').tap()
    await button(page, 'Unpair browser').tap()
    const reloaded = page.waitForEvent('load')
    await button(page.getByRole('dialog', { name: 'Unpair this browser?' }), 'Unpair browser').tap()
    await reloaded
    assert.equal(await page.evaluate(() => sessionStorage.getItem('ended')), '[]')
  }, { pushRequest })

  const show = (page, value) => page.evaluate((value) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value })
    document.dispatchEvent(new Event('visibilitychange'))
  }, value)
  mobile('the phone reports whether the page is in view', async ({ page, visible }) => {
    assert.deepEqual(visible, [true])
    await show(page, 'hidden')
    await show(page, 'visible')
    for (let i = 0; i < 50 && visible.length < 3; i++) await page.waitForTimeout(20)
    assert.deepEqual(visible, [true, false, true])
  })
  mobile('an older gateway gets no visibility report', async (f) => {
    const { page, visible } = f
    await show(page, 'hidden')
    await show(page, 'visible')
    await page.waitForTimeout(200)
    assert.deepEqual(visible, [])
    assert.equal(f.connections, 1)
  }, { rewrite: (text) => text.replace(',"push":true', '') })

  for (const [name, standalone, text] of [
    ['Safari on iPhone', false, /Add to Home Screen/], ['a browser without push', undefined, /does not support notifications\./],
  ]) mobile('notifications explain what is missing in ' + name, async ({ page }) => {
    await page.addInitScript((standalone) => {
      delete window.PushManager
      if (standalone !== undefined) Object.defineProperty(navigator, 'standalone', { value: standalone })
    }, standalone)
    await page.reload()
    await button(page, 'Settings').tap()
    await page.locator('.rs-push').getByText(text).waitFor()
    assert.equal(await page.locator('.rs-push input').count(), 0)
  })

  mobile('a refused permission and an old gateway are explained', async ({ page }) => {
    await fakePush(page)
    await page.evaluate(() => { window.fakePush.answer = 'denied' })
    await button(page, 'Settings').tap()
    const card = page.locator('.rs-push')
    await card.getByLabel('An agent waits for an answer').tap()
    await card.getByText(/Blocked in this browser/).waitFor()
    assert.equal(await card.locator('input').count(), 0)
    await button(page, 'Close settings').tap()
    await page.evaluate(() => { window.fakePush.permission = 'default' })
    await page.route('**/api/push', (route) => route.fulfill({ status: 403, body: '{}' }))
    await button(page, 'Settings').tap()
    await card.getByText(/does not support notifications yet/).waitFor()
    assert.equal(await card.locator('input').count(), 0)
  }, { pushRequest })
}
