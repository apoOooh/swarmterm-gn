import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { random } from './relay.mjs'
import { pendingChat } from './mobile-fixture.mjs'

const origin = 'https://remote.invalid'
const button = (page, name) => page.getByRole('button', { name, exact: true })
export const discard = page => page.getByRole('dialog', { name: 'Discard and reload?' })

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

async function until(done) {
  const end = Date.now() + 5000
  while (!done()) {
    assert.ok(Date.now() < end, 'Timed out')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

// A reload replaces the document and with it this mark.
const mark = page => page.evaluate(() => { window.sameDocument = true })
const same = page => page.evaluate(() => window.sameDocument === true)

/** The browser reports a window without controls. `ios` is a Home Screen app on iPhone. */
export const standalone = (page, ios) => page.addInitScript((ios) => {
  if (ios) return Object.defineProperty(navigator, 'standalone', { value: true, configurable: true })
  const real = window.matchMedia.bind(window)
  window.matchMedia = (query) => query === '(display-mode: standalone)'
    ? Object.assign(new EventTarget(), { matches: true, media: query }) : real(query)
}, ios)

const appCard = page => page.locator('.rs-card').filter({ has: page.getByRole('heading', { name: 'App', exact: true }) })
const hint = page => page.getByText('SwarmTerm can be an app on this device.')

/** Safari or another browser on iPhone, not the Home Screen app. */
const iphone = page => page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: false, configurable: true }))

/** The browser is ready to install. Counts in the page how often the prompt opens. */
const offer = (page, outcome) => page.evaluate((outcome) => {
  window.prompts ??= 0
  const event = new Event('beforeinstallprompt', { cancelable: true })
  event.prompt = async () => {
    window.prompts++
    // The browser can finish before it reports the answer.
    if (outcome === 'at once') dispatchEvent(new Event('appinstalled'))
    if (outcome === 'failed') throw Error('Refused')
  }
  event.userChoice = Promise.resolve({ outcome: outcome === 'at once' ? 'accepted' : outcome })
  dispatchEvent(event)
  return event.defaultPrevented
}, outcome)

/** No sideways scrolling and no cut text, also at 320 px and twice the text size. */
async function fits(page, area) {
  await page.setViewportSize({ width: 320, height: 640 })
  for (const size of ['', '28px']) {
    await area.evaluate((el, size) => el.querySelectorAll('*').forEach(e => { e.style.fontSize = size }), size)
    assert.deepEqual(await area.evaluate((el) => [el, ...el.querySelectorAll('*')]
      .filter(e => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline').map(e => e.tagName)), [])
  }
  await area.evaluate((el) => el.querySelectorAll('*').forEach(e => { e.style.fontSize = '' }))
}

const field = page => page.getByLabel('Paste pairing link')
const paste = (page, text, type = 'text/plain') => field(page).evaluate((el, [text, type]) => {
  const clipboardData = new DataTransfer()
  if (text) clipboardData.setData(type, text)
  const event = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })
  el.dispatchEvent(event)
  return event.defaultPrevented
}, [text, type])

/** Collects every place where a secret turns up that is not the tab's own storage. */
function watchLeaks(page, secret) {
  const found = []
  page.on('request', (r) => {
    if ((r.url() + JSON.stringify(r.headers()) + (r.postData() ?? '')).includes(secret)) found.push('request')
  })
  page.on('console', (m) => { if (m.text().includes(secret)) found.push('console') })
  return async () => [...found, ...await page.evaluate((secret) => [
    ['page', document.documentElement.outerHTML], ['address', location.href],
    ['history', JSON.stringify(history.state) ?? ''],
    ['field', [...document.querySelectorAll('input, textarea')].map(e => e.value).join()],
    ['local storage', JSON.stringify({ ...localStorage })],
  ].filter(([, text]) => text.includes(secret)).map(([name]) => name), secret)]
}

export function registerPwa(mobile) {
  mobile('Reload app returns to the underlying chat once and rejects a replaced pane', async f => {
    const { page } = f
    await standalone(page)
    await page.reload()
    await page.getByText('Remote access', { exact: true }).tap()
    const chat = page.getByText('All tests passed.')
    const reload = async () => {
      await chat.waitFor()
      await button(page, 'Show session controls').tap()
      await button(page, 'Settings').tap()
      await Promise.all([page.waitForEvent('load'), button(page, 'Reload app').tap()])
    }
    await reload()
    await chat.waitFor()
    assert.equal(await page.evaluate(() => sessionStorage.getItem('remote.return.v1')), null)
    f.snapshot.workspaces[0].panes[1].generation = 'replacement'
    await reload()
    await page.getByText(/Session changed/).waitFor()
    assert.equal(await chat.count(), 0)
  })

  mobile('Reload app stays on the PC list even with a remembered PC', async ({ page }) => {
    await standalone(page)
    await page.reload()
    await page.locator('.connection-device').tap()
    await page.getByText('Your computers').waitFor()
    await button(page, 'Settings').tap()
    await Promise.all([page.waitForEvent('load'), button(page, 'Reload app').tap()])
    await page.getByText('Manage access').waitFor()
    assert.equal(await page.locator('.connection-device').count(), 0)
  })

  mobile('Reload app preserves Live output underneath Settings', async ({ page }) => {
    await standalone(page)
    await page.reload()
    await page.getByText('Remote access', { exact: true }).tap()
    await page.getByText('All tests passed.').waitFor()
    await button(page, 'Show session controls').tap()
    await button(page, 'Live output').tap()
    await page.getByText('12 passed', { exact: true }).first().waitFor()
    await button(page, 'Show session controls').tap()
    await button(page, 'Settings').tap()
    await Promise.all([page.waitForEvent('load'), button(page, 'Reload app').tap()])
    await page.getByText('12 passed', { exact: true }).first().waitFor()
  })

  mobile('Reload app restores the same saved conversation after access handles rotate', async f => {
    const { page } = f
    const saved = structuredClone(f.snapshot.workspaces[0])
    saved.id = 'archive'
    saved.saved = true
    saved.name = 'Saved workspace'
    saved.generation = 'permission1'
    saved.panes = [{ id: 'snapshot-0', status: 'saved', name: 'Archived chat', agent: 'codex', history: true }]
    f.snapshot.workspaces.push(saved)
    await standalone(page)
    await page.reload()
    await button(page, 'Saved').tap()
    await page.getByText('Archived chat', { exact: true }).tap()
    await page.getByText('All tests passed.').waitFor()
    await button(page, 'Show session controls').tap()
    await button(page, 'Settings').tap()
    saved.generation = 'permission2'
    await Promise.all([page.waitForEvent('load'), button(page, 'Reload app').tap()])
    await page.getByText('All tests passed.').waitFor()
    assert.ok(f.requests.every(q => q.op === 'watch'))
  })

  mobile('input notification distinguishes identically named conversations in different workspaces', async f => {
    const { page } = f
    const pc = await page.evaluate(() => localStorage.getItem('pc'))
    const notice = random()
    const other = structuredClone(f.snapshot.workspaces[0])
    other.id = 'second'
    other.panes[1].notice = notice
    other.panes[1].generation = 'other-process'
    f.snapshot.workspaces.push(other)
    f.content = (q, data) => {
      if (q.workspaceId === 'second') data.page.messages[1].text = 'The second chat'
      return data
    }
    await page.getByText('Remote access', { exact: true }).first().tap()
    await page.getByText('All tests passed.').waitFor()
    await page.evaluate(input => navigator.serviceWorker.dispatchEvent(
      new MessageEvent('message', { origin: location.origin, data: { input } })), '#input=' + pc + '.' + notice)
    await page.getByText('The second chat').waitFor()
    assert.ok(f.requests.every(q => q.op === 'watch'))
  })

  mobile('input notification opens Chat without history and Back returns there from Live output', async f => {
    const { page } = f
    const pc = await page.evaluate(() => localStorage.getItem('pc'))
    const notice = random()
    f.snapshot.workspaces[0].panes[0].notice = notice
    await page.goto('about:blank')
    await page.goto(origin + '/#input=' + pc + '.' + notice)
    await pendingChat(f, 'other')
    await button(page, 'Show session controls').tap()
    await button(page, 'Live output').tap()
    await page.getByText('12 passed').waitFor()
    await button(page, 'Back to chat').tap()
    await pendingChat(f, 'other')
    await page.goForward()
    await page.getByText('12 passed').waitFor()
  })

  mobile('input notification opens a specific chat on cold and warm starts and rejects stale links', async f => {
    const { page } = f
    const pc = await page.evaluate(() => localStorage.getItem('pc'))
    const notice = random()
    f.snapshot.workspaces[0].panes[1].notice = notice
    const input = '#input=' + pc + '.' + notice
    await page.goto('about:blank')
    f.expired = true
    await page.goto(origin + '/' + input)
    const chat = page.getByText('All tests passed.')
    await chat.waitFor()
    assert.equal(page.url(), origin + '/')
    await page.reload()
    await page.getByText('Remote access', { exact: true }).waitFor()
    const tap = hash => page.evaluate(input => navigator.serviceWorker.dispatchEvent(
      new MessageEvent('message', { origin: location.origin, data: { input } })), hash)
    await tap(input)
    await chat.waitFor()
    await page.getByLabel('Message codex').fill('keep this draft')
    await button(page, 'Show session controls').tap()
    await button(page, 'Settings').tap()
    await tap(input)
    await button(page, 'Stay here').tap()
    await page.getByRole('dialog', { name: 'Settings' }).waitFor()
    await tap(input)
    await button(page, 'Open chat').tap()
    await page.locator('dialog[open]').waitFor({ state: 'detached' })
    assert.equal(await page.getByLabel('Message codex').inputValue(), 'keep this draft')
    await page.getByLabel('Message codex').fill('')
    await tap('#input=' + pc + '.' + random())
    await page.getByText(/chat is no longer available/).waitFor()
    assert.equal(await chat.count(), 0)
    assert.equal(f.requests.some(q => q.op === 'prompt.send'), false)
  })
  mobile('a new version is offered on return and a draft survives until confirmed', async ({ page }) => {
    await draft(page, 'Keep this')
    await mark(page)
    const seen = await deploy(page, await nextBuild())
    await page.evaluate(() => {
      const real = window.fetch
      window.pageReads = 0
      window.fetch = (url, options) => { if (url === '/') window.pageReads++; return real(url, options) }
    })
    const notice = page.getByRole('status').filter({ hasText: 'Update ready' })
    await comeBack(page, 4)
    assert.equal(await page.evaluate(() => window.pageReads), 0, 'At most one check in five minutes')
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
    const before = seen.reads
    await comeBack(page, 12)
    await until(() => seen.reads > before)
    await page.waitForTimeout(200)
    assert.equal(await notice.count(), 0)
    await button(page, 'Show session controls').tap()
    await button(page, 'Settings').tap()
    await button(page, 'Reload app').tap()
    // Leaving the question leaves Settings open.
    await discard(page).waitFor()
    await page.keyboard.press('Escape')
    await discard(page).waitFor({ state: 'detached' })
    assert.equal(await page.getByRole('dialog', { name: 'Settings' }).isVisible(), true)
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
      await until(() => seen.reads === 1)
      await page.waitForTimeout(200)
      assert.equal(await page.getByText('Update ready').count(), 0)
      await page.unroute(origin + '/')
    }
  })

  mobile('reloading asks about anything that only this window holds', async (f) => {
    const { page } = f
    const settings = { revision: 'one', permissions: { titles: false, logs: false }, boot: undefined }
    f.respond = (q) => q.op === 'settings.get' ? { settings } : {}
    f.snapshot.settingsAvailable = true
    await f.push(f.snapshot)
    const reload = button(page, 'Reload app')
    const asks = async () => {
      await reload.tap()
      await button(discard(page), 'Cancel').tap()
      await discard(page).waitFor({ state: 'detached' })
      assert.equal(await same(page), true)
    }
    await standalone(page)
    await page.reload()
    await mark(page)
    await button(page, 'Settings').tap()
    await page.getByText('Stream captured output').tap()
    await asks()
    await button(page, 'Discard edits').tap()
    await button(page, 'Close settings').tap()

    // Text typed for a CLI menu.
    await page.getByText('Remote access', { exact: true }).click()
    f.snapshot.workspaces[0].panes[1].menu = { id: 'm1', view: 'v1' }
    await f.push(f.snapshot)
    await button(page, 'Open menu').tap()
    await button(page, 'Keyboard').tap()
    await page.getByLabel('Text for the menu').fill('opus')
    await button(page, 'Show session controls').tap()
    await button(page, 'Settings').tap()
    await asks()
  })

  mobile('reloading asks about a reply without text', async ({ page }) => {
    await standalone(page)
    await page.reload()
    await page.getByText('Remote access', { exact: true }).click()
    await page.locator('.reply-to').last().tap()
    await button(page, 'Cancel reply').waitFor()
    await button(page, 'Show session controls').tap()
    await button(page, 'Settings').tap()
    await button(page, 'Reload app').tap()
    await discard(page).waitFor()
  })

  mobile('with nothing to lose the notice reloads at once', async ({ page }) => {
    await page.getByText('Remote access', { exact: true }).waitFor()
    await mark(page)
    await deploy(page, await nextBuild())
    await comeBack(page)
    await Promise.all([page.waitForEvent('load'), button(page, 'Reload').tap()])
    assert.equal(await same(page), false)
  })

  mobile('an unfinished registration is asked about and keeps its own link', async (f) => {
    const { page } = f
    await standalone(page)
    const setup = await f.scanSetup()
    await button(page, 'Register this PC').waitFor()
    await button(page, 'Settings').tap()
    await button(page, 'Reload app').tap()
    await button(discard(page), 'Cancel').tap()
    await button(page, 'Close settings').tap()
    // A scan while the gateway still registers this PC must not interfere.
    const held = Promise.withResolvers()
    await page.route('**/api/enroll', async (route) => { await held.promise; await route.fallback() })
    await button(page, 'Register this PC').tap()
    await page.evaluate((hash) => { location.hash = hash }, 'pair=' + random() + '.' + random())
    await page.getByText('SwarmTerm was busy with another step. Scan the code again.').waitFor()
    held.resolve()
    await page.getByRole('heading', { name: 'Waiting for your PC' }).waitFor()
    assert.deepEqual([setup.posts, setup.exposed], [1, false])
  })

  mobile('an installed window reloads from Settings, but not without a connection', async ({ page }) => {
    const card = appCard(page)
    await button(page, 'Settings').tap()
    await card.waitFor()
    assert.equal(await button(card, 'Reload app').count(), 0, 'A browser tab has a reload control of its own')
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

  mobile('a dialog opened during the connection check is asked about', async ({ page }) => {
    await page.getByText('Remote access', { exact: true }).waitFor()
    await mark(page)
    await deploy(page, await nextBuild())
    await comeBack(page)
    await button(page, 'Reload').waitFor()
    const held = Promise.withResolvers()
    await page.route(origin + '/', async (route) => {
      if (!route.request().isNavigationRequest()) await held.promise
      return route.fallback()
    })
    await button(page, 'Reload').tap()
    await page.getByText('Checking…').waitFor()
    await button(page, 'Settings').tap()
    held.resolve()
    await button(discard(page), 'Cancel').tap()
    assert.equal(await same(page), true)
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
    const scan = (id = target) => page.evaluate((hash) => { location.hash = hash }, 'pair=' + id + '.' + secret)
    const stored = () => page.evaluate((secret) => ({
      text: document.documentElement.outerHTML.includes(secret), address: location.href,
      session: Object.values(sessionStorage).some(v => v.includes(secret)),
      local: Object.values(localStorage).some(v => v.includes(secret)),
    }), secret)
    const dialog = page.getByRole('dialog', { name: 'Leave this session and use the scanned link?' })

    // Nothing but a pairing link may end a session.
    for (const hash of ['reauth', 'pairing', 'else=' + target]) {
      await page.evaluate((hash) => { location.hash = hash }, hash)
      await page.waitForFunction(() => !location.hash)
    }
    assert.equal(await dialog.count(), 0)
    assert.equal(await same(page), true)

    await scan()
    await dialog.getByText(/discards unsent drafts/).waitFor()
    assert.deepEqual(await stored(), { text: false, address: origin + '/', session: false, local: false })
    await button(dialog, 'Stay here').tap()
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await page.getByLabel('Message codex').inputValue(), 'Still here')
    assert.deepEqual(await stored(), { text: false, address: origin + '/', session: false, local: false })
    assert.equal(f.connections, 1)

    await scan(random())
    await dialog.waitFor()
    // A second scan replaces the first question.
    await scan()
    await page.waitForFunction(() => !location.hash)
    await button(dialog, 'Use scanned link').tap()
    await page.getByRole('heading', { name: 'Waiting for your PC' }).waitFor()
    assert.deepEqual(await stored(), { text: false, address: origin + '/', session: true, local: false })
    assert.ok(await page.evaluate((id) => sessionStorage.getItem('pair').startsWith(id + '.'), target))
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
    await deploy(page)
    await button(page, 'Sign in here').tap()
    await page.getByText('Cannot reach SwarmTerm. Check your connection.').waitFor()
    await page.unroute(origin + '/')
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

  mobile('an iPhone app shows every draft that signing in would discard', async (f) => {
    const { page } = f
    await standalone(page, true)
    await page.reload()
    f.snapshot.workspaces[0].name = 'Workspace'
    const [other, remote] = f.snapshot.workspaces[0].panes
    other.history = remote.files = true
    f.respond = q => q.op === 'prompt.send' ? { waitingForInput: true } : {}
    await f.push(f.snapshot)
    await draft(page, 'Parked text')
    await page.locator('.reply-to').last().tap()
    await button(page, 'Attachments and references').tap()
    const choosing = page.waitForEvent('filechooser')
    await button(page, 'Choose files').tap()
    await (await choosing).setFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('synthetic') })
    await button(page, 'Show session controls').tap()
    await button(page, 'Back to workspaces').tap()
    await page.getByText('Other pane', { exact: true }).click()
    await page.getByText('All tests passed.').waitFor()
    // One message is held for this pane, another is still being written.
    Object.assign(other, { status: 'blocked', action: 'pick', input: 'wait', question: 'Approve changes?' })
    await f.push(f.snapshot)
    await page.getByText('Approve changes?').waitFor()
    await page.getByLabel('Message codex').fill('Held text')
    await button(page, 'Queue').click()
    await page.getByRole('region', { name: 'Waiting messages' }).getByText('Held text').waitFor()
    await page.getByLabel('Message codex').fill('Active text')
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { window.copied = text } } })
    })
    f.expired = true
    f.disconnect()
    await button(page, 'Sign in here').waitFor()
    const parked = page.getByRole('group', { name: 'Workspace · Remote access' })
    const text = await parked.getByLabel('Unsent draft').inputValue()
    assert.match(text, /All tests passed\.[^]*Parked text$/, 'The quote of a reply is part of it')
    await parked.getByText('notes.txt').waitFor()
    await button(parked, 'Copy draft').tap()
    await page.getByText('Draft copied.').waitFor()
    assert.equal(await page.evaluate(() => window.copied), text)
    const rest = page.getByRole('group', { name: 'Workspace · Other pane' })
    assert.deepEqual(await rest.getByLabel('Unsent draft').evaluateAll(all => all.map(el => el.value)), ['Active text', 'Held text'])
    await rest.getByText('Not sent · Previous message').waitFor()
    assert.equal(await button(rest, 'Copy draft').count(), 2)
  })

  mobile('an iPhone app warns if only text of a closed pane is left', async (f) => {
    const { page } = f
    await standalone(page, true)
    await page.reload()
    f.snapshot.workspaces[0].name = 'Workspace'
    await f.push(f.snapshot)
    await draft(page, 'From a closed pane')
    f.snapshot.workspaces[0].panes.pop()
    await f.push(f.snapshot)
    await page.getByText('Previous draft').waitFor()
    f.expired = true
    f.disconnect()
    await page.getByText('Copy your unsent text before you sign in.').waitFor()
    const group = page.getByRole('group', { name: 'Workspace · Remote access' })
    assert.equal(await group.getByLabel('Unsent draft').inputValue(), 'From a closed pane')
    await button(group, 'Copy draft').waitFor()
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

  mobile('the install button opens the browser prompt once and then says what to do', async ({ page }) => {
    const card = appCard(page)
    await button(page, 'Settings').tap()
    await card.getByText('Install and create shortcut').waitFor()
    await fits(page, card)
    assert.equal(await button(card, 'Install app').count(), 0)

    assert.equal(await offer(page, 'dismissed'), true, 'The browser must not ask by itself')
    await button(card, 'Install app').waitFor()
    await fits(page, card)
    assert.equal(await page.evaluate(() => window.prompts), 0)
    await button(card, 'Install app').tap()
    await card.getByText('Install and create shortcut').waitFor()
    assert.equal(await button(card, 'Install app').count(), 0)
    assert.equal(await page.evaluate(() => window.prompts), 1)

    await offer(page, 'failed')
    await button(card, 'Install app').tap()
    await card.getByText('Install and create shortcut').waitFor()

    await offer(page, 'accepted')
    const progress = card.getByRole('status')
    assert.equal(await progress.evaluate(el => !el.textContent && getComputedStyle(el).display), 'block')
    await button(card, 'Install app').tap()
    assert.equal(await progress.evaluate(el => document.activeElement === el), true)
    await card.getByText('Your device is adding SwarmTerm.').waitFor()
    await fits(page, card)
    await page.evaluate(() => dispatchEvent(new Event('appinstalled')))
    await card.getByText('Installed. Open SwarmTerm from the Home Screen and close this tab.').waitFor()
    await fits(page, card)
    assert.equal(await page.evaluate(() => window.prompts), 3)
    assert.equal(await button(card, 'Install app').count(), 0)

    await offer(page, 'at once')
    await button(card, 'Install app').tap()
    await card.getByText('Installed. Open SwarmTerm').waitFor()
    await page.waitForTimeout(100)
    assert.equal(await card.getByText('is adding SwarmTerm').count(), 0)
  })

  mobile('a tab that becomes the app window says so', async ({ page }) => {
    await page.addInitScript(() => {
      const real = window.matchMedia.bind(window)
      const mode = window.displayMode = Object.assign(new EventTarget(), { matches: false })
      window.matchMedia = query => query === '(display-mode: standalone)' ? mode : real(query)
    })
    await page.reload()
    await button(page, 'Settings').tap()
    const reload = button(appCard(page), 'Reload app')
    await appCard(page).waitFor()
    assert.equal(await reload.count(), 0)
    await page.evaluate(() => { window.displayMode.matches = true; window.displayMode.dispatchEvent(new Event('change')) })
    await reload.waitFor()
  })

  mobile('only a browser on iPhone advises to install before pairing', async (f) => {
    const { page } = f
    const advice = page.getByText('Install it before you pair.')
    await field(page).waitFor()
    await page.getByText(/scan its QR code/).waitFor()
    assert.equal(await advice.count(), 0)
    await iphone(page)
    await page.reload()
    await page.getByText(/scan its QR code/).waitFor()
    await advice.waitFor()
    await paste(page, origin + '/#pair=' + random() + '.' + random())
    await page.getByRole('heading', { name: 'Waiting for your PC' }).waitFor()
    await advice.waitFor()
    await button(page, 'Cancel pairing').tap()
    await paste(page, origin + '/#setup=' + random() + '.' + random())
    await button(page, 'Register this PC').waitFor()
    await advice.waitFor()
    await button(page, 'Cancel').tap()
    await standalone(page, true)
    await page.reload()
    await page.getByText('This app is not paired with the PC.').waitFor()
    assert.equal(await advice.count(), 0)
  }, { unpaired: true })

  mobile('Safari on iPhone still advises to install while the PC waits for approval', async (f) => {
    const { page } = f
    await iphone(page)
    const setup = await f.scanSetup()
    await button(page, 'Register this PC').tap()
    await page.getByRole('heading', { name: 'Waiting for your PC' }).waitFor()
    await setup.online()
    await setup.approval.promise
    await page.getByRole('heading', { name: 'Approve on your PC' }).waitFor()
    await page.getByText('Install it before you pair.').waitFor()
    await fits(page, page.locator('.pc-approval'))
  })

  mobile('a key that cannot be read keeps the field, a damaged invitation brings it', async (f) => {
    const { page } = f
    await page.getByTitle('Back to PCs').tap()
    await button(page, 'Connect').waitFor()
    assert.equal(await field(page).count(), 0)
    await page.evaluate(() => sessionStorage.setItem('pair', 'damaged'))
    await button(page, 'Connect').tap()
    await page.getByText('Link expired or invalid.').waitFor()
    await field(page).waitFor()
    await page.evaluate(() => {
      sessionStorage.removeItem('pair')
      IDBObjectStore.prototype.get = () => { throw new DOMException('Denied') }
    })
    await button(page, 'Connect').tap()
    await page.getByText('Link expired or invalid.').waitFor({ state: 'detached' })
    assert.equal(await field(page).count(), 1)
  })

  mobile('a paired browser shows no field for links, the iPhone app does', async ({ page }) => {
    await page.getByTitle('Back to PCs').tap()
    await button(page, 'Connect').waitFor()
    assert.equal(await field(page).count(), 0)
    await standalone(page, true)
    await page.reload()
    await page.getByTitle('Back to PCs').tap()
    await field(page).waitFor()
  })

  mobile('the card in the installed window and on iPhone fits a small screen', async ({ page }) => {
    const card = appCard(page)
    await iphone(page)
    await page.reload()
    await button(page, 'Settings').tap()
    await card.getByText('Add to Home Screen').waitFor()
    await card.getByText('sign in and pair there').waitFor()
    assert.equal(await card.getByRole('button').count(), 0)
    await fits(page, card)
    await standalone(page)
    await page.reload()
    await button(page, 'Settings').tap()
    await card.getByText('Installed. Reload to get the latest version.').waitFor()
    await fits(page, card)
  })

  mobile('the first pairing mentions the app once', async (f) => {
    const { page } = f
    await hint(page).waitFor()
    await fits(page, page.locator('.update-notice'))
    await button(page, 'Dismiss install hint').tap()
    await hint(page).waitFor({ state: 'detached' })
    const setup = await f.scanSetup()
    await button(page, 'Register this PC').tap()
    await page.getByRole('heading', { name: 'Waiting for your PC' }).waitFor()
    await setup.online()
    const { approve } = await setup.approval.promise
    await approve()
    await page.getByText('Scanned PC workspace').first().waitFor()
    assert.equal(await hint(page).count(), 0)
  }, { installHint: true })

  mobile('pairing in an installed window needs no hint', async ({ page }) => {
    await page.getByText('Remote access', { exact: true }).waitFor()
    assert.equal(await hint(page).count(), 0)
  }, { installHint: true, beforePair: (page) => standalone(page) })

  mobile('a fresh iPhone app signs in, registers and pairs from a pasted link', async (f) => {
    const { page } = f
    const setup = await f.scanSetup(false)
    await page.getByText('This app is not paired with the PC.').waitFor()
    assert.equal(setup.logins, 1)
    const leaks = watchLeaks(page, setup.link.split('.').at(-1))
    await fits(page, page.locator('.paste-link'))
    await paste(page, setup.link)
    await button(page, 'Register this PC').waitFor()
    assert.equal(setup.posts, 0, 'Registration still needs a tap')
    assert.deepEqual(await leaks(), [])
    await button(page, 'Register this PC').tap()
    await page.getByRole('heading', { name: 'Waiting for your PC' }).waitFor()
    await setup.online()
    const { number, approve } = await setup.approval.promise
    await page.getByRole('status').filter({ hasText: number }).waitFor()
    assert.equal(setup.requests.length, 0, 'Nothing is shown before approval on the PC')
    await approve()
    await page.getByText('Scanned PC workspace').first().waitFor()
    assert.deepEqual([setup.exposed, await leaks()], [false, []])
  }, { unpaired: true, beforePair: (page) => standalone(page, true) })

  mobile('a pasted link must come from this site and be complete', async (f) => {
    const { page } = f
    await field(page).waitFor()
    const [id, secret] = f.pairingLink.split('=')[1].split('.')
    const leaks = watchLeaks(page, secret)
    const refused = page.getByRole('alert').filter({ hasText: 'That is not a pairing link from this site.' })
    const pair = '#pair=' + id + '.' + secret
    for (const text of [
      'https://remote.invalid.example/' + pair, 'http://remote.invalid/' + pair, 'https://user@remote.invalid/' + pair,
      origin + '/other' + pair, origin + '/?next=1' + pair, origin + '/#reauth', origin + '/#other=' + secret,
      'javascript:' + secret, secret, pair,
    ]) {
      await paste(page, text)
      await refused.waitFor()
      assert.equal(await field(page).inputValue(), '')
      // A link that is accepted for its site takes the message away again.
      await paste(page, origin + '/#pair=' + id)
      await page.getByText('Link expired or invalid.').waitFor()
      await refused.waitFor({ state: 'detached' })
    }
    for (const hash of ['pair=' + id, 'pair=' + id + '.' + id, 'pair=' + id + '.' + secret + '.setup',
      'enroll=' + id + '.' + secret, 'setup=' + secret, 'pair=' + id + '.' + secret.slice(1)]) {
      await paste(page, secret)
      await refused.waitFor()
      await paste(page, origin + '/#' + hash)
      await refused.waitFor({ state: 'detached' })
      await page.getByText('Link expired or invalid.').waitFor()
      assert.ok(await page.evaluate(() => ['setup', 'enroll', 'pair'].every(kind => sessionStorage.getItem(kind) === null)))
    }
    // Without text in the event the browser's own paste follows, and only `input` has the link.
    assert.equal(await paste(page, ''), false)
    assert.equal(await refused.count(), 0)
    await field(page).evaluate((el, text) => {
      el.value = text
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }))
    }, origin + '/other' + pair)
    await refused.waitFor()
    assert.equal(await field(page).inputValue(), '')
    // A copied link can come as an address only.
    assert.equal(await paste(page, '# Copied\r\n' + origin + '/#pair=' + id + '\r\n' + origin + '/\r\n', 'text/uri-list'), true)
    await refused.waitFor({ state: 'detached' })
    // Typed text waits for the button. Text that a keyboard inserts at once does not.
    await field(page).pressSequentially('abc')
    assert.equal(await field(page).inputValue(), 'abc')
    await button(page, 'Use link').tap()
    await refused.waitFor()
    assert.equal(await field(page).inputValue(), '')
    assert.deepEqual(await leaks(), [])
    assert.equal(f.connections, 0)
    // A word that is still being composed is not a paste.
    await field(page).evaluate((el) => {
      for (let i = 1; i <= 30; i++) {
        el.value = 'c'.repeat(i)
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: el.value, isComposing: true }))
      }
    })
    assert.equal((await field(page).inputValue()).length, 30)
    // The new text can replace text of the same length.
    await field(page).evaluate((el) => {
      for (let i = 0; i < 150; i++) {
        el.value += 'a'
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: 'a' }))
      }
      el.value = 'b'.repeat(150)
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: el.value }))
    })
    await refused.waitFor()
    assert.equal(await field(page).inputValue(), '')
    // So can a paste.
    await field(page).pressSequentially('abc')
    await field(page).evaluate((el) => {
      el.value = 'xyz'
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }))
    })
    assert.equal(await field(page).inputValue(), '')
    await field(page).fill('  ' + f.pairingLink + '\n')
    await page.getByText('Remote access', { exact: true }).waitFor()
    assert.deepEqual(await leaks(), [])
  }, { unpaired: true })

  mobile('an expired pasted link says how to get a fresh one', async (f) => {
    const { page } = f
    await field(page).waitFor()
    const leaks = watchLeaks(page, 'e'.repeat(64))
    // The gateway does not know this registration any more.
    await paste(page, origin + '/#setup=' + random() + '.' + 'e'.repeat(64))
    await button(page, 'Register this PC').tap()
    await page.getByText('Enrollment expired.').waitFor()
    await field(page).waitFor()
    // A pairing link for a PC that never comes online ends after two minutes.
    await page.clock.install()
    await paste(page, origin + '/#pair=' + random() + '.' + 'e'.repeat(64))
    await page.getByRole('heading', { name: 'Waiting for your PC' }).waitFor()
    await page.clock.fastForward(121000)
    await page.getByText('Pairing stopped.').waitFor()
    await field(page).waitFor()
    assert.deepEqual(await leaks(), [])
    assert.equal(await page.evaluate(() => sessionStorage.getItem('pair')), null)
  }, { unpaired: true })
}
