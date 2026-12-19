import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { connect } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { gateway, random } from './relay.mjs'

const origin = 'https://remote.invalid'
const msg = (ws) => once(ws, 'message').then(([data]) => JSON.parse(data))
const credentials = () => ({ id: random(), token: random(), enroll: random() })

async function fixture(t) {
  const users = {
    a: { owner: 'first', expires: Date.now() + 600000 },
    b: { owner: 'second', expires: Date.now() + 600000 },
  }
  const api = gateway({
    origin,
    filename: ':memory:',
    authenticate(req) {
      const user = users[req.headers.cookie]
      if (user?.expires > Date.now()) return user
    },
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
    assert.deepEqual(await msg(pc), { kind: 'online' })
    return pc
  }
  async function join(pc, id) {
    const phone = await open('browser')
    const joined = msg(pc)
    phone.send(JSON.stringify({ id }))
    assert.deepEqual(await msg(phone), { kind: 'joined' })
    assert.deepEqual(await joined, { kind: 'joined' })
    return phone
  }
  async function pair() {
    const device = await enroll()
    const pc = await online(device)
    return { device, pc, phone: await join(pc, device.id) }
  }
  return { users, open, http, register, enroll, online, join, pair }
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
  assert.equal((await http('enroll', 'a', body)).status, 404)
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

relayTest('logout ends browser access and leaves the desktop available', async ({ pair, http }) => {
  const { pc, phone } = await pair()
  const closed = once(phone, 'close')
  const left = msg(pc)
  const result = await http('logout', 'a', {})
  assert.equal(result.status, 200)
  assert.match(result.headers.get('set-cookie'), /Max-Age=0/)
  await closed
  assert.deepEqual(await left, { kind: 'left' })
  assert.equal((await http('devices')).status, 401)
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

relayTest('a congested desktop detaches its sender and can accept another phone', async ({ pair, join }, t) => {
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
