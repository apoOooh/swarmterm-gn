import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { connect } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { CLOSE, gateway, PULSE_MS, random, sparse } from './relay.mjs'

const origin = 'https://remote.invalid'
const msg = (ws) => once(ws, 'message').then(([data]) => JSON.parse(data))
function until(ws, kind) {
  return new Promise((resolve) => {
    ws.on('message', function check(data) {
      const frame = JSON.parse(data)
      if (frame.kind !== kind) return
      ws.off('message', check)
      resolve(frame)
    })
  })
}
const credentials = () => ({ id: random(), token: random(), enroll: random() })

async function fixture(t) {
  const events = []
  const renewed = []
  const users = {
    a: { owner: 'first', expires: Date.now() + 600000 },
    b: { owner: 'second', expires: Date.now() + 600000 },
  }
  let supersede
  const api = gateway({
    onSuperseded(handler) { supersede = handler },
    origin,
    filename: ':memory:',
    authenticate(req) {
      const user = users[req.headers.cookie]
      if (user?.expires > Date.now()) return user
    },
    idleExpired: req => req.headers.cookie === 'idle',
    renew: (user) => renewed.push(user),
    log: (event) => events.push(event),
  })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  const host = '127.0.0.1:' + api.address().port
  const sockets = new Set()
  // The gateway clears its heartbeat in the server's close listener. Wait for
  // that listener before another test can replace the global timer functions.
  t.after(async () => {
    const stopped = once(api, 'close')
    api.close()
    const disconnected = [...sockets].map((ws) => {
      const closed = once(ws, 'close')
      ws.terminate()
      return closed
    })
    await Promise.all([stopped, ...disconnected])
  })

  async function open(
    path,
    cookie = path === 'desktop' ? undefined : 'a',
    from = path === 'desktop' ? 'http://tauri.localhost' : origin,
  ) {
    const headers = cookie ? { cookie } : {}
    const ws = new WebSocket('ws://' + host + '/ws/' + path, { origin: from, headers })
    sockets.add(ws)
    ws.once('close', () => sockets.delete(ws))
    await once(ws, 'open')
    return ws
  }
  const http = (path, cookie = 'a', body, headers = {}) =>
    fetch('http://' + host + '/api/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { origin, cookie, 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })

  async function register(device) {
    const ws = await open('desktop')
    const closed = once(ws, 'close')
    ws.send(JSON.stringify(device))
    assert.deepEqual(await msg(ws), { kind: 'pending' })
    assert.equal((await closed)[0], 4002)
  }
  async function enroll() {
    const device = credentials()
    await register(device)
    const result = await http('enroll', 'a', { id: device.enroll })
    assert.equal(result.status, 200)
    assert.deepEqual(await result.json(), { device: device.id })
    return device
  }
  async function online({ id, token }) {
    const pc = await open('desktop')
    pc.send(JSON.stringify({ id, token }))
    assert.deepEqual(await msg(pc), { kind: 'online', beats: true, push: true, alerts: 1 })
    return pc
  }
  // Like the real peers: the PC answers every join with one handshake value.
  async function join(pc, id, hello = {}) {
    const phone = await open('browser')
    const joined = until(pc, 'joined')
    phone.send(JSON.stringify({ id, ...hello }))
    assert.equal((await msg(phone)).kind, 'joined')
    await joined
    const nonce = random()
    pc.send(nonce)
    assert.deepEqual(await msg(phone), { kind: 'data', value: nonce })
    return phone
  }
  async function pair() {
    const device = await enroll()
    const pc = await online(device)
    return { device, pc, phone: await join(pc, device.id) }
  }
  return { users, events, supersede, renewed, open, http, register, enroll, online, join, pair }
}

function relayTest(name, run) {
  test(name, { timeout: 10000 }, async (t) => run(await fixture(t), t))
}

relayTest('upgrade requires a known route, trusted origin and browser session', async ({ open }) => {
  await assert.rejects(open('browser', 'missing'), /Unexpected server response: 401/)
  for (const path of ['desktop', 'browser']) {
    await assert.rejects(open(path, 'a', 'https://other.invalid'), /Unexpected server response: 403/)
  }
  await assert.rejects(open('unknown'), /Unexpected server response: 404/)
})

relayTest('at capacity new upgrades fail without evicting current clients', async ({ open, pair }, t) => {
  const upgrade = t.mock.method(WebSocketServer.prototype, 'handleUpgrade')
  const { pc, phone } = await pair()
  // Simulate saturation on this server without allocating hundreds of TCP sockets.
  const clients = upgrade.mock.calls[0].this.clients
  Object.defineProperty(clients, 'size', { value: 256, configurable: true })
  try {
    await assert.rejects(open('browser'), /Unexpected server response: 503/)
  } finally {
    delete clients.size
  }
  phone.send('still attached')
  assert.deepEqual(await msg(pc), { kind: 'data', value: 'still attached' })
})

relayTest('only idle device checks carry a wake hint and still require authentication', async ({ http }) => {
  const hint = 'X-Swarmterm-Session'
  const response = await http('devices', 'idle')
  assert.equal(response.status, 401)
  assert.equal(response.headers.get(hint), 'idle')
  assert.equal((await http('devices', 'unknown')).headers.get(hint), null)
  assert.equal((await http('devices', 'a')).headers.get(hint), null)
  assert.equal((await http('logout', 'idle', {})).headers.get(hint), null)
})

relayTest('malformed or cross-origin mutations cannot revoke a device or echo input', async ({ http, enroll }) => {
  const { id } = await enroll()
  for (const [body, headers, status] of [
    ['{', {}, 400],
    ['null', {}, 400],
    [{ id: [id] }, {}, 400],
    [{ id: 'x'.repeat(1024) }, {}, 413],
    [{ id }, { origin: 'https://other.invalid' }, 403],
    [{ id }, { 'Content-Type': 'text/plain' }, 403],
  ]) {
    const response = await http('revoke', 'a', body, headers)
    assert.equal(response.status, status)
    assert.deepEqual(await response.json(), {})
  }
  assert.equal((await http('revoke', 'missing', { id })).status, 401)
  const [device] = await (await http('devices')).json()
  assert.deepEqual(device, { id, seen: device.seen, online: false })
})

relayTest('enrollment is single-use and expired codes cannot register', async ({ http, register, enroll }, t) => {
  const device = await enroll()
  assert.equal((await http('enroll', 'a', { id: device.enroll })).status, 404)
  const stale = credentials()
  await register(stale)
  const later = Date.now() + 180001
  t.mock.method(Date, 'now', () => later)
  assert.equal((await http('enroll', 'a', { id: stale.enroll })).status, 404)
})

test('heartbeat frees expired enrollment codes for a fresh registration', { timeout: 10000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { register, http } = await fixture(t)
  const stale = credentials()
  await register(stale)
  const later = Date.now() + 180001
  t.mock.method(Date, 'now', () => later)
  t.mock.timers.tick(20000)
  const fresh = { ...credentials(), enroll: stale.enroll }
  await register(fresh)
  const response = await http('enroll', 'a', { id: fresh.enroll })
  assert.deepEqual(await response.json(), { device: fresh.id })
})

relayTest('device quota is per owner', async ({ enroll, http, register }) => {
  for (let i = 0; i < 20; i++) await enroll()
  const device = credentials()
  await register(device)
  const body = { id: device.enroll }
  assert.equal((await http('enroll', 'a', body)).status, 409)
  assert.equal((await http('enroll', 'b', body)).status, 200)
})

relayTest('foreign owner and second browser cannot displace a linked phone', async ({ open, http, enroll, online, join }) => {
  const { id, token } = await enroll()
  const pc = await online({ id, token })
  assert.deepEqual(await (await http('devices', 'b')).json(), [])
  assert.equal((await http('revoke', 'b', { id })).status, 404)
  async function denied(cookie) {
    const other = await open('browser', cookie)
    other.send(JSON.stringify({ id }))
    assert.equal((await once(other, 'close'))[0], 4004)
  }
  await denied('b')
  const phone = await join(pc, id)
  await denied('a')
  const spoof = JSON.stringify({ kind: 'revoked' })
  phone.send(spoof)
  assert.deepEqual(await msg(pc), { kind: 'data', value: spoof })
  pc.send('reply')
  assert.deepEqual(await msg(phone), { kind: 'data', value: 'reply' })
})

relayTest('superseded sessions immediately detach active sockets', async ({ pair, users, supersede }) => {
  const { pc, phone } = await pair()
  const closed = once(phone, 'close')
  const left = msg(pc)
  users.a.expires = 0
  supersede(users.a)
  assert.equal((await closed)[0], 4007)
  assert.deepEqual(await left, { kind: 'left' })
})

relayTest('logout ends browser access and leaves the desktop available', async ({ pair, http, events }) => {
  const { pc, phone } = await pair()
  const closed = once(phone, 'close')
  const left = msg(pc)
  const result = await http('logout', 'a', {})
  assert.equal(result.status, 200)
  assert.match(result.headers.get('set-cookie'), /Max-Age=0/)
  await closed
  assert.deepEqual(await left, { kind: 'left' })
  assert.equal((await http('devices')).status, 401)
  assert.equal(events.find((e) => e.reason === 'logout').session_left_s, 0)
})

relayTest('revocation detaches both peers and rejects old credentials', async ({ pair, http, open }) => {
  const { pc, phone, device: { id, token } } = await pair()
  const closed = Promise.all([once(pc, 'close'), once(phone, 'close')])
  assert.equal((await http('revoke', 'a', { id })).status, 200)
  await closed
  assert.deepEqual(await (await http('devices')).json(), [])
  const stale = await open('desktop')
  stale.send(JSON.stringify({ id, token }))
  assert.deepEqual(await msg(stale), { kind: 'revoked' })
})

relayTest('only the correct token can replace a desktop and replacement starts detached', async (f) => {
  const { pc, phone, device } = await f.pair()
  const invalid = await f.open('desktop')
  invalid.send(JSON.stringify({ id: device.id, token: random() }))
  await once(invalid, 'close')
  phone.send('original')
  assert.equal((await msg(pc)).value, 'original')
  const closed = Promise.all([once(pc, 'close'), once(phone, 'close')])
  const replacement = await f.online(device)
  assert.equal((await closed)[1][0], 4001)
  const next = await f.join(replacement, device.id)
  next.send('new')
  assert.equal((await msg(replacement)).value, 'new')
})

for (const sender of ['pc', 'phone']) {
  relayTest('session expiry blocks the next frame from ' + sender, async ({ pair, users }, t) => {
    const peers = await pair()
    const received = []
    peers.phone.on('message', (frame) => received.push(frame))
    const left = msg(peers.pc)
    const closed = once(peers.phone, 'close')
    t.mock.method(Date, 'now', () => users.a.expires)
    peers[sender].send('after expiry')
    await closed
    assert.deepEqual(received, [])
    assert.deepEqual(await left, { kind: 'left' })
  })
}

relayTest('idle handshakes time out while attached clients remain usable', async (f, t) => {
  const device = await f.enroll()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pc = await f.online(device)
  const phone = await f.join(pc, device.id)
  const idle = await f.open('browser')
  const closed = once(idle, 'close')
  t.mock.timers.tick(8000)
  await closed
  phone.send('active')
  assert.equal((await msg(pc)).value, 'active')
})

relayTest('malformed, binary and oversized handshakes release their slots', async ({ open, enroll, online, join }) => {
  const device = await enroll()
  const pc = await online(device)
  const hello = JSON.stringify({ id: device.id })
  for (const payload of ['{', Buffer.from(hello), hello.padEnd(1025)]) {
    const invalid = await open('browser')
    invalid.send(payload)
    await once(invalid, 'close')
  }
  await join(pc, device.id)
})

relayTest('oversized frames are rejected before reaching the desktop', async ({ pair }) => {
  const { pc, phone } = await pair()
  const left = msg(pc)
  const closed = once(phone, 'close')
  phone.send('x'.repeat(1024 * 1024 + 1))
  assert.deepEqual(await left, { kind: 'left' })
  await closed
})

relayTest('rate limit resets after one second and drops frame 36', async ({ pair }, t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { pc, phone } = await pair()
  now += 1001
  for (let i = 1; i <= 35; i++) {
    phone.send(String(i))
    assert.deepEqual(await msg(pc), { kind: 'data', value: String(i) })
  }
  phone.send('36')
  assert.deepEqual(await msg(pc), { kind: 'left' })
})

relayTest('a congested desktop detaches its sender and can accept another phone', async ({ pair, join, events }, t) => {
  const upgrade = t.mock.method(WebSocketServer.prototype, 'handleUpgrade')
  const { pc, phone, device } = await pair()
  const clients = upgrade.mock.calls[0].this.clients
  const desktop = [...clients].find((ws) => ws.desktop)
  Object.defineProperty(desktop, 'bufferedAmount', { value: 2097153, configurable: true })
  phone.send('over budget')
  assert.deepEqual(await msg(pc), { kind: 'left' })
  delete desktop.bufferedAmount
  const next = await join(pc, device.id)
  next.send('recovered')
  assert.equal((await msg(pc)).value, 'recovered')
  assert.equal(events.find((e) => e.event === 'ws_close' && e.role === 'browser').reason, 'pc_buffer')
})

test('rejected upgrade releases the server socket even when the client stays open', { timeout: 5000 }, async (t) => {
  const origin = 'https://remote.invalid'
  const api = gateway({ origin, filename: ':memory:', authenticate: () => undefined })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  const accepted = once(api, 'connection')
  const client = connect({ host: '127.0.0.1', port: api.address().port, allowHalfOpen: true })
  const clientClosed = once(client, 'close')
  t.after(async () => {
    const stopped = once(api, 'close')
    client.destroy()
    api.close()
    await Promise.all([stopped, clientClosed])
  })
  const [server] = await accepted
  const released = once(server, 'close')
  const ended = once(client, 'end')
  let response = ''
  client.setEncoding('ascii')
  client.on('data', (chunk) => {
    response += chunk
  })
  client.write(
    'GET /ws/browser HTTP/1.1\r\nHost: remote.invalid\r\nOrigin: ' + origin +
      '\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
  )
  await ended
  assert.match(response, /^HTTP\/1\.1 401 Unauthorized\r\n/)
  await released
  assert.equal(client.writable, true)
})

const closed = (ws) => once(ws, 'close').then(([code]) => code)

relayTest('the same tab replaces its own dead socket at once, another tab must ask', async ({ pair, open, join }) => {
  const { pc, device: { id }, phone: anonymous } = await pair()
  const gone = closed(anonymous)
  const tab = random()
  const first = await join(pc, id, { tab, beats: true, take: true })
  assert.equal(await gone, CLOSE.replaced)
  for (const hello of [{ beats: true }, { tab: random(), beats: true }, { tab: 'x', beats: true }, { tab: random() }]) {
    const other = await open('browser')
    other.send(JSON.stringify({ id, ...hello }))
    assert.equal(await closed(other), hello.beats ? CLOSE.inUse : CLOSE.offline)
  }
  const left = until(pc, 'left')
  const replaced = closed(first)
  const again = await join(pc, id, { tab, beats: true })
  await left
  assert.equal(await replaced, CLOSE.replaced)
  again.send('still works')
  assert.equal((await until(pc, 'data')).value, 'still works')
})

relayTest('nobody but the owner can take over a phone', async ({ pair, open }) => {
  const { pc, phone, device: { id } } = await pair()
  const other = await open('browser', 'b')
  other.send(JSON.stringify({ id, take: true, beats: true }))
  assert.equal(await closed(other), CLOSE.offline)
  phone.send('mine')
  assert.equal((await msg(pc)).value, 'mine')
})

relayTest('frames for an earlier phone never reach its successor', async ({ pair, open }) => {
  const { pc, device: { id } } = await pair()
  const next = await open('browser')
  const received = []
  next.on('message', (data) => received.push(JSON.parse(data)))
  const joined = until(pc, 'joined')
  next.send(JSON.stringify({ id, take: true }))
  await joined
  // The PC learns of both changes only after sending for earlier phones.
  const third = await open('browser')
  const frames = []
  third.on('message', (data) => frames.push(JSON.parse(data)))
  const joinedAgain = until(pc, 'joined')
  third.send(JSON.stringify({ id, take: true }))
  await joinedAgain
  const nonces = [random(), random()]
  for (const frame of ['sealed for the first', nonces[0], 'sealed for the second', nonces[1], 'sealed for the third'])
    pc.send(frame)
  while (frames.length < 3) await once(third, 'message')
  assert.deepEqual(received, [{ kind: 'joined' }])
  assert.deepEqual(frames.map((f) => f.value), [undefined, nonces[1], 'sealed for the third'])
})

relayTest('a late frame after the phone left keeps the PC online', async ({ pair, join }) => {
  const { pc, phone, device } = await pair()
  const left = until(pc, 'left')
  phone.close()
  await left
  pc.send('late')
  const next = await join(pc, device.id)
  next.send('hello')
  assert.equal((await until(pc, 'data')).value, 'hello')
})

relayTest('a slow phone is closed instead of the PC', async ({ pair, join, events }, t) => {
  const upgrade = t.mock.method(WebSocketServer.prototype, 'handleUpgrade')
  const { pc, phone, device } = await pair()
  const slow = [...upgrade.mock.calls[0].this.clients].find((ws) => !ws.desktop)
  Object.defineProperty(slow, 'bufferedAmount', { value: 2097153, configurable: true })
  const code = closed(phone)
  pc.send('over budget')
  assert.equal(await code, CLOSE.slow)
  await join(pc, device.id)
  assert.equal(events.find((e) => e.event === 'ws_close' && e.role === 'browser').reason, 'phone_buffer')
})

relayTest('heartbeats reach peers that asked for them and report a hung PC', async ({ pair, join }, t) => {
  const { pc, phone, device } = await pair()
  // Older phones have no heartbeat. Their frame is opaque data.
  phone.send('ping')
  assert.equal((await msg(pc)).value, 'ping')
  const next = await join(pc, device.id, { beats: true, take: true })
  next.send('{"kind":"ping"}')
  assert.deepEqual(await msg(next), { kind: 'pong' })
  // Measure from the PC's heartbeat, excluding scheduler latency before
  // the test sees its reply.
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  pc.send('{"kind":"pong"}')
  pc.send('{"kind":"ping"}')
  assert.deepEqual(await until(pc, 'pong'), { kind: 'pong' })
  now += 30000
  next.send('{"kind":"ping"}')
  const { quiet } = await msg(next)
  assert.equal(quiet, 30000)
})

// Tests of the pulse own the clock, so they build their fixture themselves.
function pulseTest(name, run) {
  test(name, { timeout: 10000 }, async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    const f = await fixture(t)
    const tick = () => { now += PULSE_MS; t.mock.timers.tick(PULSE_MS) }
    await run(f, tick, (ms) => { now += ms })
  })
}

pulseTest('a silent PC is dropped within 25 seconds while an answering phone stays', async ({ pair, events, renewed, users }, tick) => {
  const { pc, phone } = await pair()
  pc._socket.pause()
  const gone = closed(phone)
  let ticks = 0
  while (!events.some((e) => e.reason === 'silent') && ticks < 10) {
    const pinged = once(phone, 'ping')
    tick()
    ticks++
    if (ticks < 4) await pinged
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  pc._socket.resume()
  assert.ok(ticks <= 5, String(ticks))
  assert.equal(await gone, CLOSE.peer)
  assert.ok(renewed.length && renewed.every((user) => user === users.a))
})

pulseTest('a PC in the middle of one slow frame stays connected', async ({ pair, events }, tick) => {
  const { pc } = await pair()
  // Without reading it cannot answer a ping either, like a busy uplink.
  pc._socket.pause()
  const header = Buffer.alloc(14)
  header.writeUInt16BE(0x81ff)
  header.writeUInt32BE(900000, 6)
  pc._socket.write(header)
  for (let i = 0; i < 12; i++) {
    pc._socket.write('x'.repeat(1000))
    await new Promise((resolve) => setTimeout(resolve, 20))
    tick()
  }
  assert.deepEqual(events.filter((e) => e.event === 'ws_close' && e.device), [])
  pc._socket.resume()
})

pulseTest('a pause of the gateway itself disconnects nobody', async ({ pair, events }, tick, sleep) => {
  const { pc } = await pair()
  sleep(600000 - 1)
  const pinged = once(pc, 'ping')
  tick()
  await pinged
  // The fixture's sign-in ended during the pause. Only that closes the phone.
  assert.deepEqual(events.filter((e) => e.reason === 'silent'), [])
})

pulseTest('an idle phone hears why its session ended', async ({ pair, users }, tick, sleep) => {
  const { pc, phone } = await pair()
  users.a.expires = Date.now() + 1
  sleep(2)
  const code = closed(phone)
  const left = until(pc, 'left')
  tick()
  assert.equal(await code, CLOSE.expired)
  await left
})

relayTest('only a connection or an action renews the sign-in, not a page asking for the list', async (f) => {
  const { users, renewed, http, open } = f
  const { pc, device } = await f.pair()
  renewed.length = 0
  assert.equal((await http('devices')).status, 200)
  const refused = await open('browser')
  refused.send(JSON.stringify({ id: device.id, beats: true }))
  assert.equal(await closed(refused), CLOSE.inUse)
  assert.deepEqual(renewed, [])
  await f.join(pc, device.id, { beats: true, take: true })
  assert.deepEqual(renewed, [users.a])
  assert.equal((await http('revoke', 'b', { id: device.id })).status, 404)
  assert.deepEqual(renewed, [users.a, users.b])
})

test('events anyone can cause are logged once a minute with a count', (t) => {
  let now = 1800000000000
  t.mock.method(Date, 'now', () => now)
  const events = []
  const log = sparse((event) => events.push(event))
  for (let i = 0; i < 1000; i++) log({ event: 'upgrade_rejected', role: 'browser', status: 401 })
  log({ event: 'upgrade_rejected', role: 'browser', status: 403 })
  assert.equal(events.length, 2)
  now += 60000
  log({ event: 'upgrade_rejected', role: 'browser', status: 401 })
  assert.deepEqual(events[2], { event: 'upgrade_rejected', role: 'browser', status: 401, skipped: 999 })
})

relayTest('the log names reasons without content, tokens or full IDs', async ({ pair, events, join, open }) => {
  const { pc, phone, device } = await pair()
  phone.send('private words')
  await msg(pc)
  const next = await join(pc, device.id, { beats: true, take: true })
  next.send(JSON.stringify({
    kind: 'closed', code: 1006, trigger: 'private words', visible: 'private words', online: true,
    quiet_ms: 'private words', ready_s: 12, attempts: 2, extra: 'private words',
  }))
  next.send('after')
  await until(pc, 'data')
  await assert.rejects(open('browser', 'missing'))
  assert.deepEqual(events.find((e) => e.event === 'phone_closed'), {
    event: 'phone_closed', conn: events.find((e) => e.event === 'phone_closed').conn, device: device.id.slice(0, 8),
    code: 1006, trigger: 'other', visible: false, online: true, quiet_ms: undefined, ready_s: 12, attempts: 2,
  })
  assert.ok(events.some((e) => e.event === 'upgrade_rejected' && e.status === 401))
  const text = JSON.stringify(events)
  for (const secret of ['private', device.id, device.token, 'first', '127.0.0.1']) assert.ok(!text.includes(secret))
})
