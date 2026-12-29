import assert from 'node:assert/strict'

const button = (page, name) => page.getByRole('button', { name, exact: true })

// A push manager that never talks to a push service.
async function fakePush(page) {
  await page.addInitScript(() => {
    const registrations = new Map()
    const state = window.fakePush = {
      asked: 0, answer: 'granted', permission: 'default',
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
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
      getRegistration: async (scope) => registrations.get(scope),
      async register(script, { scope }) {
        if (script !== '/sw.js') throw Error('Unexpected script')
        let current = null
        const registration = registrations.get(scope) ?? {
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
    } })
  })
  await page.reload()
}

export function registerPush(mobile) {
  const sent = []
  const pushRequest = async (url) => {
    sent.push(new URL(url).pathname.split('/')[4])
    return new Response(null, { status: 201 })
  }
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

  mobile('signing out removes the subscription while the session is still valid', async ({ page }) => {
    // An offline PC keeps the page on the list of computers, where Settings works too.
    await page.route('**/api/devices', async (route) => {
      const rows = [{ id: await page.evaluate(() => localStorage.getItem('pc')), online: false, seen: Date.now() }]
      await route.fulfill({ json: rows })
    })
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
