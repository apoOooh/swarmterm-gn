import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { random } from './relay.mjs'

const origin = 'https://remote.invalid'
const button = (page, name) => page.getByRole('button', { name, exact: true })
const discard = page => page.getByRole('dialog', { name: 'Discard and reload?' })

async function draft(page, text) {
  await page.getByText('Remote access', { exact: true }).click()
  await page.getByText('All tests passed.').waitFor()
  await page.getByLabel('Message codex').fill(text)
}

/** Serve another answer for the page from now on. Counts how often it is read. */
async function deploy(page, answer) {
  const seen = { reads: 0 }
  await page.route(origin + '/', async (route) => {
    seen.reads++
    if (route.request().isNavigationRequest()) return route.fallback()
    return answer ? route.fulfill(answer) : route.abort()
  })
  return seen
}
const built = () => readFile(new URL('../web/dist/index.html', import.meta.url), 'utf8')
async function nextBuild() {
  const html = await built()
  const body = html.replace(/(\/assets\/[\w-]+)\.js/, '$1x.js')
  assert.notEqual(body, html)
  return { contentType: 'text/html', body }
}

/** Return to the page, six minutes later unless told otherwise. */
const comeBack = (page, minutes = 6) => page.evaluate((ms) => {
  const now = Date.now
  Date.now = () => now() + ms
  document.dispatchEvent(new Event('visibilitychange'))
  Date.now = now
}, minutes * 60000)

// A reload replaces the document and with it this mark.
const mark = page => page.evaluate(() => { window.sameDocument = true })
const same = page => page.evaluate(() => window.sameDocument === true)

/** The browser reports a window without controls. `ios` is a Home Screen app on iPhone. */
const standalone = (page, ios) => page.addInitScript((ios) => {
  if (ios) return Object.defineProperty(navigator, 'standalone', { value: true })
  const real = window.matchMedia.bind(window)
  window.matchMedia = (query) => query === '(display-mode: standalone)'
    ? Object.assign(new EventTarget(), { matches: true, media: query }) : real(query)
}, ios)

export function registerPwa(mobile) {
  mobile('a new version is offered on return and a draft survives until confirmed', async ({ page }) => {
    await draft(page, 'Keep this')
    await mark(page)
    const seen = await deploy(page, await nextBuild())
    const notice = page.getByRole('status').filter({ hasText: 'Update ready' })
    await comeBack(page, 4)
    assert.equal(seen.reads, 0, 'At most one check in five minutes')
    await comeBack(page)
    await notice.waitFor()
    assert.equal(await same(page), true)
    await button(notice, 'Reload').tap()
    await button(discard(page), 'Cancel').tap()
    assert.equal(await page.getByLabel('Message codex').inputValue(), 'Keep this')
    assert.equal(await same(page), true)

    await button(page, 'Dismiss update notice').tap()
    await notice.waitFor({ state: 'detached' })
    // The version that was dismissed is not announced again, but stays in Settings.
    await comeBack(page, 12)
    await page.waitForTimeout(300)
    assert.equal(await notice.count(), 0)
    await button(page, 'Show session controls').tap()
    await button(page, 'Settings').tap()
    await button(page, 'Reload app').tap()
    await Promise.all([page.waitForEvent('load'), button(discard(page), 'Discard and reload').tap()])
    assert.equal(await same(page), false)
  })

  mobile('an unchanged page, an error and a foreign page show no update', async ({ page }) => {
    await page.getByText('Remote access', { exact: true }).waitFor()
    const answers = [
      { contentType: 'text/html', body: await built() },
      { status: 500, contentType: 'text/html', body: (await nextBuild()).body },
      { contentType: 'text/html', body: '<title>Sign in to this Wi-Fi</title><script type="module" src="/portal.js"></script>' },
      undefined,
    ]
    let minutes = 0
    for (const answer of answers) {
      const seen = await deploy(page, answer)
      await comeBack(page, minutes += 6)
      const until = Date.now() + 5000
      while (!seen.reads && Date.now() < until) await page.waitForTimeout(50)
      assert.equal(seen.reads, 1)
      await page.waitForTimeout(200)
      assert.equal(await page.getByText('Update ready').count(), 0)
      await page.unroute(origin + '/')
    }
  })

  mobile('an installed window reloads from Settings, but not without a connection', async ({ page }) => {
    const card = page.locator('.rs-card').filter({ has: page.getByRole('heading', { name: 'App', exact: true }) })
    await button(page, 'Settings').tap()
    await page.getByRole('heading', { name: 'This browser' }).waitFor()
    assert.equal(await card.count(), 0, 'A browser tab has a reload control of its own')
    await standalone(page)
    await page.reload()
    await mark(page)
    await button(page, 'Settings').tap()
    await deploy(page)
    await button(card, 'Reload app').tap()
    await card.getByText('Cannot reach SwarmTerm. Check your connection.').waitFor()
    assert.equal(await same(page), true)
    await page.unroute(origin + '/')
    await Promise.all([page.waitForEvent('load'), button(card, 'Reload app').tap()])
    await page.getByText('Remote access', { exact: true }).waitFor()
  })

  mobile('a link scanned while connected asks before it leaves the session', async (f) => {
    const { page } = f
    await draft(page, 'Still here')
    await mark(page)
    const alerts = []
    page.on('dialog', (d) => { alerts.push(d.type()); void d.dismiss() })
    const secret = random(), target = random()
    const leaks = []
    page.on('request', (r) => {
      if ((r.url() + JSON.stringify(r.headers()) + (r.postData() ?? '')).includes(secret)) leaks.push('request')
    })
    page.on('console', (m) => { if (m.text().includes(secret)) leaks.push('console') })
    const scan = () => page.evaluate((hash) => { location.hash = hash }, 'pair=' + target + '.' + secret)
    const stored = () => page.evaluate((secret) => ({
      text: document.documentElement.outerHTML.includes(secret), address: location.href,
      session: Object.values(sessionStorage).some(v => v.includes(secret)),
      local: Object.values(localStorage).some(v => v.includes(secret)),
    }), secret)
    const dialog = page.getByRole('dialog', { name: 'Leave this session and use the scanned link?' })

    await scan()
    await dialog.getByText(/Unsent drafts/).waitFor()
    assert.deepEqual(await stored(), { text: false, address: origin + '/', session: false, local: false })
    await button(dialog, 'Stay here').tap()
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await page.getByLabel('Message codex').inputValue(), 'Still here')
    assert.deepEqual(await stored(), { text: false, address: origin + '/', session: false, local: false })
    assert.equal(f.connections, 1)

    await scan()
    await dialog.waitFor()
    // A second scan replaces the first question.
    await scan()
    await button(dialog, 'Use scanned link').tap()
    await page.getByRole('heading', { name: 'Waiting for your PC' }).waitFor()
    assert.deepEqual(await stored(), { text: false, address: origin + '/', session: true, local: false })
    assert.equal(await same(page), true)
    await button(page, 'Cancel pairing').tap()
    assert.equal((await stored()).session, false)
    assert.deepEqual([alerts, leaks], [[], []])
  })

  mobile('an iPhone app signs in without a second window and warns about a draft', async (f) => {
    const { page } = f
    await standalone(page, true)
    await page.reload()
    await draft(page, 'Copy me')
    await page.evaluate(() => {
      window.opened = 0
      window.open = () => { window.opened++; return null }
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { window.copied = text } } })
    })
    f.expired = true
    f.disconnect()
    await button(page, 'Sign in here').waitFor()
    assert.equal(await button(page, 'Sign in again').count(), 0)
    assert.equal(await page.getByLabel('Unsent draft').inputValue(), 'Copy me')
    await button(page, 'Copy draft').tap()
    await page.getByText('Draft copied.').waitFor()
    assert.equal(await page.evaluate(() => window.copied), 'Copy me')
    await button(page, 'Sign in here').tap()
    const dialog = page.getByRole('dialog', { name: 'Discard local drafts and sign in?' })
    await button(dialog, 'Cancel').tap()
    assert.equal(await page.getByLabel('Unsent draft').inputValue(), 'Copy me')
    assert.equal(await page.evaluate(() => window.opened), 0)
    await button(page, 'Sign in here').tap()
    await button(dialog, 'Discard and sign in').tap()
    // Back from sign-in, the app reconnects to its last PC.
    await page.getByText('Remote access', { exact: true }).waitFor()
    assert.equal(f.expired, false)
  })

  mobile('pairing in an installed window asks to keep the key, and a refusal is fine', async ({ page }) => {
    await page.getByText('Remote access', { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => window.persistCalls), 1)
  }, {
    beforePair: async (page) => {
      await standalone(page)
      await page.addInitScript(() => {
        window.persistCalls = 0
        navigator.storage.persist = async () => { window.persistCalls++; return false }
      })
    },
  })
}
