// Each phone gets a fresh in-memory relay, paired desktop and browser profile.
// The synthetic secure origin enables Web Crypto. Only loopback traffic leaves Playwright.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { WebSocket } from 'ws'
import { gateway, random } from './relay.mjs'
import { channel, importSecret } from '../../src/remote/channel.ts'

const origin = 'https://remote.invalid'

export function inventory(generation = 'g2', saved = false) {
  const status = (generation) => saved ? { status: 'saved' } : { status: 'idle', generation }
  return {
    id: 'inventory',
    workspaces: [{
      id: 'w',
      saved,
      name: 'SwarmTerm GN ' + 'workspace'.repeat(8),
      panes: [
        { id: 'other', name: 'Other pane', agent: 'codex', ...status(generation), history: false },
        { id: 'p', name: 'Remote access', agent: 'codex', ...status('g1'), history: true },
      ],
    }],
  }
}

export function history(text, key, older) {
  return { page: { found: true, older, messages: [{ role: 'assistant', text, key }] } }
}

// Pending Chat renders before the PC receives its live watch for question forms.
export async function pendingChat(f, paneId) {
  await f.page.getByText(/Chat history is not available yet/).waitFor()
  await f.untilRequest(rows => {
    const watch = rows.findLast(q => q.op === 'watch')
    return watch?.paneId === paneId && watch.text === 'live' && watch.forms
  })
}

function content(q) {
  const target = q.workspaceId + '/' + q.paneId
  const chat = history('All tests passed.', '2', '1')
  chat.page.messages.unshift({ role: 'user', text: 'Run the tests.', key: '1' })
  return {
    id: 'content', target, generation: q.generation,
    ...(q.text === 'live' ? { output: '12 passed' } : chat),
  }
}

function desktop(pc, secret, state, report) {
  let link, nonce, paired
  let queue = Promise.resolve()
  const send = async (data) => pc.send(await link.seal(data))
  // Serialize test-driven updates with responses so channel counters stay in order.
  state.push = (data) => (queue = queue.then(() => send(data)))
  async function receive(raw) {
    const msg = JSON.parse(raw.toString())
    if (msg.kind === 'joined') {
      nonce = random()
      link = undefined
      pc.send(nonce)
      return
    }
    if (msg.kind !== 'data') return
    if (!link) {
      link = await channel(await importSecret(paired ?? secret), nonce, msg.value, true)
      return
    }
    const q = await link.open(msg.value)
    if (q.id === 'hello') {
      if (!paired && state.approval) {
        // Calculate the comparison independently of the browser. Do not
        // block the receive queue: a premature watch must remain observable.
        const n = createHash('sha256').update(q.replacement).digest().readUInt32BE()
        const digits = String(n).padStart(10, '0')
        state.approval.resolve({
          number: digits.slice(0, 5) + ' ' + digits.slice(5),
          approve() {
            paired = q.replacement
            return state.push({ id: 'paired' })
          },
        })
        return
      }
      const id = paired ? 'ready' : 'paired'
      paired ??= q.replacement
      return send({ id })
    }
    state.requests.push(q)
    state.received?.emit('request')
    if (q.op === 'watch') {
      if (q.paneId) await state.beforeWatch?.(q)
      await send(state.snapshot)
      if (q.paneId) {
        const workspace = state.snapshot.workspaces.find((w) => w.id === q.workspaceId)
        const pane = workspace.panes.find((p) => p.id === q.paneId)
        assert.equal(q.generation, pane.generation)
        if (q.text === 'live' ? workspace.saved : !pane.history) return send({ id: q.id })
        const data = content(q)
        await send(state.content?.(q, data) ?? data)
        await send({ id: 'content', target: data.target, generation: 'old', error: 'Stale content' })
      }
      return send({ id: q.id })
    }
    const reply = await state.respond(q)
    if (reply !== undefined) await send({ id: q.id, ...reply })
  }
  pc.on('message', (raw) => {
    queue = queue.then(() => receive(raw)).catch(report)
  })
}

async function serve(route, host, state) {
  const url = new URL(route.request().url())
  // WebKit routes local previews here too. Let the browser resolve its own blobs.
  if (url.protocol === 'blob:' && url.origin === origin) return route.continue()
  if (url.origin !== origin) return route.abort()
  const path = url.pathname
  // The page can close while a response is being read, especially when
  // listed() deliberately holds it past the close event. Keep reading the
  // response for assertions but never deliver it to an already closed page.
  // A new sign-in tab can navigate before Playwright has a page for it.
  const request = route.request()
  const page = request.isNavigationRequest() || request.serviceWorker() ? null : request.frame().page()
  const deliver = options => page?.isClosed() ? route.fallback() : route.fulfill(options)
  if (path === '/auth/login') {
    state.expired = false
    return route.fulfill({ contentType: 'text/html', body: '<script>location.replace("/")</script>' })
  }
  if (path === '/api/devices') {
    // The phone retries at once. Hold its first look after a disconnect, so a
    // test can inspect the disconnected view. Foregrounding asks again.
    if (state.hold) {
      state.hold = false
      await new Promise((resolve) => setTimeout(resolve, 4000))
    }
    if (state.expired) return deliver({ status: 401, headers: state.idleExpired ? { 'X-Swarmterm-Session': 'idle' } : {} })
    const response = await route.fetch({ url: 'http://' + host + path, maxRedirects: 0 })
    await state.listed?.(response)
    return deliver({ response })
  }
  if (path === '/api/push' || path.startsWith('/api/push/')) {
    const response = await route.fetch({
      url: 'http://' + host + path, maxRedirects: 0, headers: { origin, 'content-type': 'application/json' },
    })
    return deliver({ response })
  }
  const file = path === '/' ? '/index.html' : path
  if (!/^\/(index\.html|manifest\.webmanifest|icon\.svg|[\w-]+\.png|assets\/[\w.-]+\.(js|css))$/.test(file))
    return route.fulfill({ status: 404 })
  const body = await readFile(new URL('../web/dist' + file, import.meta.url))
  const types = { js: 'application/javascript', css: 'text/css', html: 'text/html',
    svg: 'image/svg+xml', png: 'image/png', webmanifest: 'application/manifest+json' }
  return deliver({ body, contentType: types[file.split('.').at(-1)] })
}

async function closePhone(context) {
  try {
    // Keep the context's catch-all route in place while pages can still poll
    // or redirect. Closing the context first would dispose route.fetch bodies.
    // Removing a page interceptor while the page is polling lets Playwright
    // forward a request that its page handler is still answering.
    await Promise.all(context.pages().map(page => page.close()))
    await context.unrouteAll({ behavior: 'wait' })
  } finally {
    await context.close()
  }
}

export async function phone(t, browser, options = {}) {
  const state = {
    requests: [],
    received: new EventEmitter(),
    async untilRequest(predicate) {
      const signal = AbortSignal.timeout(10000)
      while (!predicate(state.requests)) await once(state.received, 'request', { signal })
    },
    connections: 0,
    visible: [],
    events: [],
    snapshot: inventory(),
    respond: () => ({}),
    ...options,
  }
  const user = { owner: 'test', expires: Number.MAX_SAFE_INTEGER }
  const api = gateway({
    origin, filename: ':memory:', authenticate: () => user, log: (event) => state.events.push(event),
    pushRequest: options.pushRequest ?? (() => { throw Error('Unexpected push') }),
  })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  const host = '127.0.0.1:' + api.address().port
  const sockets = new Set()
  const errors = []
  const report = (error) => errors.push(error)
  let context, pairedWorker
  t.after(async () => {
    try {
      if (context) await closePhone(context)
    } finally {
      pairedWorker?.close()
      const stopped = once(api, 'close')
      api.close()
      for (const ws of sockets) ws.terminate()
      await stopped
    }
    assert.deepEqual(errors, [])
  })
  function open(path, from) {
    const ws = new WebSocket('ws://' + host + '/ws/' + path, { origin: from })
    sockets.add(ws)
    ws.on('error', report)
    ws.once('close', () => sockets.delete(ws))
    return ws
  }
  const id = random(), token = random(), enroll = random(), secret = random()
  async function handshake(fields, expected) {
    const ws = open('desktop', 'http://tauri.localhost')
    await once(ws, 'open')
    ws.send(JSON.stringify(fields))
    const [frame] = await once(ws, 'message')
    assert.equal(JSON.parse(frame.toString()).kind, expected)
    return ws
  }
  await handshake({ id, token, enroll }, 'pending')
  const registration = await fetch('http://' + host + '/api/enroll', {
    method: 'POST',
    headers: { origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: enroll }),
  })
  assert.equal(registration.status, 200)
  if (options.pairedWorker) {
    pairedWorker = await options.pairedWorker({ device: { id, token, secret }, origin: 'http://' + host })
  } else desktop(await handshake({ id, token }, 'online'), secret, state, report)

  context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    // Firefox supports touch and a narrow viewport but not mobile layout emulation.
    ...(browser.browserType().name() === 'firefox' ? {} : { isMobile: true }),
    hasTouch: options.hasTouch ?? true,
    serviceWorkers: 'block',
  })
  context.setDefaultTimeout(15000)
  context.on('weberror', (event) => report(event.error()))
  await context.route('**/*', (route) => serve(route, host, state))
  await context.routeWebSocket('**/*', (front) => {
    if (state.rejectPair || front.url() !== 'wss://remote.invalid/ws/browser') return front.close()
    state.connections++
    const back = open('browser', origin)
    state.disconnect = (code) => {
      state.hold = !state.fast
      back.close(code)
    }
    const pending = []
    // A dead network: nothing passes and neither side learns of a close.
    let dead = false
    state.cut = () => { dead = true }
    front.onMessage((data) => {
      if (dead) return
      if (data.startsWith('{"kind":"visible"')) state.visible.push(JSON.parse(data).visible)
      if (back.readyState === WebSocket.OPEN) back.send(data)
      else pending.push(data)
    })
    back.on('open', () => pending.forEach((data) => back.send(data)))
    back.on('message', (data) => {
      const text = state.rewrite?.(data.toString()) ?? data.toString()
      if (!dead && text) front.send(text)
    })
    front.onClose(() => { if (!dead) back.close() })
    // Playwright's synthetic CloseEvent otherwise defaults to code 0,
    // hiding the distinction between transport and peer disconnects.
    back.on('close', (code) => { if (!dead) front.close({ code }) })
  })
  const page = await context.newPage()
  const pair = (key) => page.goto(origin + '/#pair=' + id + '.' + key)
  // The hint after a first pairing would cover part of every other test's page.
  if (!options.installHint) await page.addInitScript(() => {
    try { localStorage.setItem('swarmterm.install-hint.v1', '1') } catch { /* No storage */ }
  })
  await options.beforePair?.(page)
  if (pairedWorker) {
    // Bootstrap a previously paired key on this isolated origin. The boot
    // worker must never handle invitations or approve a new browser.
    await page.route(origin + '/seed', route => route.fulfill({ contentType: 'text/html', body: '<html></html>' }))
    await page.goto(origin + '/seed')
    await page.evaluate(async ({ id, secret }) => {
      const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
        'HKDF', false, ['deriveKey'])
      await new Promise((resolve, reject) => {
        const db = indexedDB.open('remote-v1', 1)
        db.onupgradeneeded = () => db.result.createObjectStore('phones')
        db.onerror = () => reject(db.error)
        db.onsuccess = () => {
          const tx = db.result.transaction('phones', 'readwrite')
          tx.oncomplete = () => { db.result.close(); resolve() }
          tx.onabort = () => reject(tx.error)
          tx.objectStore('phones').put(key, id)
        }
      })
      localStorage.setItem('pc', id)
    }, { id, secret })
    await page.goto(origin)
  } else if (options.unpaired) await page.goto(origin)
  else await pair(secret)
  if (!options.beforePair && !options.unpaired) await page.getByText('Remote access', { exact: true }).waitFor()
  return Object.assign(state, {
    page, retryPair: () => pair(random()),
    pairingLink: origin + '/#pair=' + id + '.' + secret,
    scanSetup: (scan) => scanSetup(page, state, host, handshake, report, scan),
  })
}

// Keep the remembered PC online and register a different, initially offline
// PC through the real gateway. The test controls when the new PC comes online.
// Without `scan` the page only opens, and the test brings in the link itself.
async function scanSetup(page, state, host, handshake, report, scan = true) {
  await page.goto('about:blank')
  const pc = { id: random(), token: random() }
  const enroll = random(), secret = random()
  await handshake({ ...pc, enroll }, 'pending')
  const offline = Promise.withResolvers()
  const next = {
    snapshot: inventory(), requests: [], approval: Promise.withResolvers(),
    posts: 0, logins: 0, exposed: false, offline: offline.promise,
    online: async () => desktop(await handshake(pc, 'online'), secret, next, report),
    selected: () => page.evaluate((id) => localStorage.getItem('pc') === id, pc.id),
  }
  next.snapshot.workspaces[0].name = 'Scanned PC workspace'
  state.listed = async (response) => {
    const rows = await response.json()
    if (rows.some((d) => d.id === pc.id && !d.online))
      offline.resolve(rows.some((d) => d.id !== pc.id && d.online))
  }
  state.expired = true
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname === '/auth/login') next.logins++
    const data = url.pathname + url.search + JSON.stringify(request.headers())
    if (data.includes(secret) || data.includes(enroll) || request.postData()?.includes(secret)) next.exposed = true
  })
  // Keep the gateway fetch in the context so closePhone drains its response.
  await page.context().route(origin + '/api/enroll', async (route) => {
    const request = route.request()
    next.posts++
    const headers = request.headers()
    if (request.method() !== 'POST' || headers['content-type'] !== 'application/json' ||
      request.postData() !== JSON.stringify({ id: enroll }))
      return route.fulfill({ status: 400 })
    const response = await route.fetch({
      url: 'http://' + host + '/api/enroll', headers: { origin, 'content-type': 'application/json' }, maxRedirects: 0,
    })
    await route.fulfill({ response })
  })
  // Never include a private fragment in Playwright error output.
  next.link = origin + '/#setup=' + enroll + '.' + secret
  await page.goto(scan ? next.link : origin, { waitUntil: 'domcontentloaded' }).catch(() => {
    throw Error('Could not open the setup page')
  })
  return next
}
