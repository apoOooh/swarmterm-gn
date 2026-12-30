import test from 'node:test'
import assert from 'node:assert/strict'
import { createECDH, randomBytes, createPublicKey, verify } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join as path } from 'node:path'
import vm from 'node:vm'
import { WebSocket } from 'ws'
import { limiter, PUSH_LIMIT, validEndpoint, vapidKey } from './push.mjs'
import { gateway, random } from './relay.mjs'

const origin = 'https://remote.invalid'
const endpoint = (name) => 'https://fcm.googleapis.com/fcm/send/' + name

async function fixture(t, options = {}) {
  const sent = [], events = []
  const service = { status: 201 }
  const users = {
    a: { owner: 'first', expires: Date.now() + 600000 },
    b: { owner: 'second', expires: Date.now() + 600000 },
  }
  const api = gateway({
    origin, filename: ':memory:', log: (event) => events.push(event),
    authenticate: (req) => users[req.headers.cookie],
    // Stands in for every push service. Nothing leaves this process.
    pushRequest: async (url, init) => {
      sent.push({ url, ...init })
      if (service.fail) throw Error('unreachable')
      return new Response(null, { status: service.status })
    },
    ...options,
  })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  const host = '127.0.0.1:' + api.address().port
  const sockets = []
  t.after(async () => {
    const stopped = once(api, 'close')
    api.close()
    for (const ws of sockets) ws.terminate()
    await stopped
  })
  async function open(role, hello) {
    const ws = new WebSocket('ws://' + host + '/ws/' + role, {
      origin: role === 'desktop' ? 'http://tauri.localhost' : origin, headers: { cookie: 'a' },
    })
    sockets.push(ws)
    ws.frames = []
    ws.on('message', (data) => ws.frames.push(JSON.parse(data)))
    await once(ws, 'open')
    ws.send(JSON.stringify(hello))
    await once(ws, 'message')
    return ws
  }
  const http = (url, body, cookie = 'a', headers = {}) => fetch('http://' + host + '/api/' + url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { origin, cookie, 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  async function enroll() {
    const device = { id: random(), token: random() }
    const enroll = random()
    await open('desktop', { ...device, enroll })
    assert.equal((await http('enroll', { id: enroll })).status, 200)
    return device
  }
  const subscribe = async (id, kind, name, cookie) =>
    (await http('push/subscribe', { id, kind, endpoint: endpoint(name) }, cookie)).status
  const on = async (id, kind, name) =>
    (await (await http('push/status', { id, kind, endpoint: endpoint(name) })).json()).on
  // The gateway answers a PC's frames in order, so a pong proves that it has seen them.
  async function settle(ws) {
    const answered = once(ws, 'message')
    ws.send('{"kind":"ping"}')
    await answered
    await new Promise((resolve) => setImmediate(resolve))
  }
  async function notify(pc, type) {
    pc.send(JSON.stringify({ kind: 'notify', type }))
    await settle(pc)
    return sent.splice(0).map(({ url }) => url.split('/').at(-1)).sort()
  }
  return { sent, events, service, users, open, http, enroll, subscribe, on, notify, settle }
}
const pushTest = (name, run, options) =>
  test(name, { timeout: 10000 }, async (t) => run(await fixture(t, options), t))

test('only push services of known browsers are contacted', () => {
  for (const url of [
    endpoint('abc:APA91b-_'), 'https://updates.push.services.mozilla.com/wpush/v2/gAAA', 'https://web.push.apple.com/QABC',
    'https://wns2-par02p.notify.windows.com/w/?token=BQYAAAB%3d',
  ]) assert.ok(validEndpoint(url), url)
  for (const url of [
    undefined, 1, '', 'fcm.googleapis.com', 'http://fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x',
    'https://user@fcm.googleapis.com/x', 'https://user:p@fcm.googleapis.com/x', 'https://fcm.googleapis.com/x#y',
    'https://fcm.googleapis.com.evil.example/x', 'https://evilfcm.googleapis.com/x', 'https://notify.windows.com/x',
    'https://evilnotify.windows.com/x', 'https://127.0.0.1/x', 'https://localhost/x', 'https://auth.rudelbruder.de/x',
    'https://FCM.googleapis.com/x', 'https://fcm.googleapis.com/a/../b', ' ' + endpoint('x'), endpoint('x'.repeat(1024)),
  ]) assert.ok(!validEndpoint(url), String(url))
})

test('the VAPID key is made once, private to its owner, and a damaged one is never replaced', (t) => {
  const folder = mkdtempSync(path(tmpdir(), 'swarmterm-push-'))
  t.after(() => rmSync(folder, { recursive: true }))
  const file = path(folder, 'vapid.pem')
  writeFileSync(file + '.new', 'left by a crash')
  const made = vapidKey(file).export({ format: 'jwk' })
  assert.deepEqual(vapidKey(file).export({ format: 'jwk' }), made)
  assert.deepEqual(readdirSync(folder), ['vapid.pem'])
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  writeFileSync(file, 'damaged')
  assert.throws(() => vapidKey(file))
  assert.equal(readFileSync(file, 'utf8'), 'damaged')
})

test('the limiter allows a burst, then one per interval, separately per key', (t) => {
  let now = 1800000000000
  t.mock.method(Date, 'now', () => now)
  const allowed = limiter(3, 1000)
  assert.deepEqual([1, 2, 3, 4].map(() => allowed('a')), [true, true, true, false])
  assert.equal(allowed('b'), true)
  now += 1000
  assert.deepEqual([allowed('a'), allowed('a')], [true, false])
})

pushTest('a request carries a valid VAPID signature, a fixed topic and no content', async (f) => {
  const { id, token } = await f.enroll()
  assert.equal(await f.subscribe(id, 'admin', 'one'), 200)
  const pc = await f.open('desktop', { id, token, paired: true })
  pc.send(JSON.stringify({ kind: 'notify', type: 'admin', reason: 'root on db1' }))
  await f.settle(pc)
  const [request] = f.sent
  assert.equal(request.url, endpoint('one'))
  assert.equal(request.method, 'POST')
  assert.equal(request.redirect, 'manual')
  assert.ok(request.signal)
  assert.equal(request.body, undefined)
  const { Authorization, ...headers } = request.headers
  assert.deepEqual(headers, { TTL: '300', Urgency: 'high', Topic: 'admin' })
  const { key } = await (await f.http('push')).json()
  const [, signed, signature, k] = Authorization.match(/^vapid t=([\w-]+\.[\w-]+)\.([\w-]+), k=([\w-]+)$/)
  assert.equal(k, key)
  const point = Buffer.from(key, 'base64url')
  assert.equal(point.length, 65)
  const publicKey = createPublicKey({ format: 'jwk', key: {
    kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url'),
  } })
  assert.ok(verify('sha256', Buffer.from(signed), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')))
  const [header, claims] = signed.split('.').map((part) => JSON.parse(Buffer.from(part, 'base64url')))
  assert.deepEqual(header, { typ: 'JWT', alg: 'ES256' })
  assert.equal(claims.aud, 'https://fcm.googleapis.com')
  assert.equal(claims.sub, origin)
  assert.ok(claims.exp > Date.now() / 1000 && claims.exp <= Date.now() / 1000 + 86400)
  assert.doesNotMatch(JSON.stringify(f.events), /fcm|root on|PRIVATE/)
  assert.deepEqual(f.events.find((e) => e.event === 'push'),
    { event: 'push', device: id.slice(0, 8), kind: 'admin', sent: 1, gone: 0, failed: 0, status: undefined })
})

pushTest('each browser gets only the kinds it chose, for this PC and its owner', async (f) => {
  const first = await f.enroll(), second = await f.enroll()
  await f.subscribe(first.id, 'admin', 'phone-admin')
  await f.subscribe(first.id, 'waiting', 'phone-waiting')
  await f.subscribe(first.id, 'waiting', 'tablet')
  await f.subscribe(second.id, 'waiting', 'other-pc')
  assert.equal(await f.subscribe(first.id, 'waiting', 'stranger', 'b'), 404)
  const pc = await f.open('desktop', first)
  assert.deepEqual(await f.notify(pc, 'waiting'), ['phone-waiting', 'tablet'])
  assert.deepEqual(await f.notify(pc, 'admin'), ['phone-admin'])
  assert.deepEqual(await f.notify(pc, 'other'), [])
})

pushTest('requests are validated like the other mutations', async (f) => {
  const { id } = await f.enroll()
  const good = { id, kind: 'admin', endpoint: endpoint('one') }
  for (const action of ['subscribe', 'unsubscribe', 'status', 'test']) {
    for (const [body, cookie, headers, status] of [
      [good, 'missing', {}, 401],
      [good, 'a', { origin: 'https://other.invalid' }, 403],
      [good, 'a', { 'Content-Type': 'text/plain' }, 403],
      [good, 'b', {}, 404],
      [{ ...good, id: random() }, 'a', {}, 404],
      [{ ...good, id: 'x' }, 'a', {}, 400],
      [null, 'a', {}, 400],
      [{ ...good, endpoint: 'https://127.0.0.1/x' }, 'a', {}, 400],
      [{ ...good, endpoint: [good.endpoint] }, 'a', {}, 400],
      [{ ...good, padding: 'x'.repeat(2048) }, 'a', {}, 413],
    ]) assert.equal((await f.http('push/' + action, body, cookie, headers)).status, status, action + ' ' + status)
  }
  for (const kind of [undefined, 'other', ['admin'], 'toString'])
    assert.equal((await f.http('push/subscribe', { ...good, kind })).status, 400)
  for (const action of ['subscribe', 'status', 'test'])
    assert.equal((await f.http('push/' + action, { ...good, id: undefined })).status, 400)
  assert.equal((await f.http('push/other', good)).status, 404)
  assert.equal((await f.http('push', undefined, 'missing')).status, 401)
  assert.deepEqual(f.sent, [])
})

pushTest('subscriptions end by switch, sign-out, revoke, unpairing on the PC and a dead endpoint', async (f) => {
  const { id, token } = await f.enroll(), other = await f.enroll()
  const remove = async (body) => (await (await f.http('push/unsubscribe', body)).json()).left
  await f.subscribe(id, 'admin', 'one')
  await f.subscribe(other.id, 'admin', 'one')
  assert.equal(await remove({ id, endpoint: endpoint('one') }), 1)
  assert.equal(await f.on(id, 'admin', 'one'), false)
  assert.equal(await f.on(other.id, 'admin', 'one'), true)
  // Someone else who learned the endpoint cannot remove it.
  assert.equal((await f.http('push/unsubscribe', { endpoint: endpoint('one') }, 'b')).status, 200)
  assert.equal(await f.on(other.id, 'admin', 'one'), true)
  await f.subscribe(id, 'admin', 'one')
  assert.equal(await remove({ endpoint: endpoint('one') }), 0)
  assert.equal(await f.on(other.id, 'admin', 'one'), false)

  await f.subscribe(id, 'admin', 'one')
  await f.open('desktop', { id, token })
  await f.open('desktop', { id, token, paired: true })
  assert.equal(await f.on(id, 'admin', 'one'), true)
  const pc = await f.open('desktop', { id, token, paired: false })
  assert.equal(await f.on(id, 'admin', 'one'), false)

  for (const status of [404, 410]) {
    await f.subscribe(id, 'admin', 'one')
    f.service.status = status
    assert.deepEqual(await f.notify(pc, 'admin'), ['one'])
    assert.equal(await f.on(id, 'admin', 'one'), false)
  }
  for (const failure of [{ status: 500 }, { status: 302 }, { fail: true }]) {
    Object.assign(f.service, failure)
    await f.subscribe(id, 'waiting', 'two')
    assert.deepEqual(await f.notify(pc, 'waiting'), ['two'])
    assert.equal(await f.on(id, 'waiting', 'two'), true)
  }
  await f.http('revoke', { id })
  assert.equal((await f.http('push/status', { id, kind: 'waiting', endpoint: endpoint('two') })).status, 404)
})

pushTest('an endpoint has one owner and one kind, and the oldest rows make room', async (f) => {
  const { id, token } = await f.enroll()
  await f.subscribe(id, 'admin', 'one')
  await f.subscribe(id, 'waiting', 'one')
  assert.equal(await f.on(id, 'admin', 'one'), false)
  for (let i = 0; i < PUSH_LIMIT; i++) await f.subscribe(id, 'waiting', 'n' + i)
  assert.equal(await f.on(id, 'waiting', 'one'), false)
  const pc = await f.open('desktop', { id, token })
  assert.equal((await f.notify(pc, 'waiting')).length, PUSH_LIMIT)
})

pushTest('a PC cannot flood its phones, and one kind does not use up the other', async (f) => {
  const { id, token } = await f.enroll()
  await f.subscribe(id, 'admin', 'admin')
  await f.subscribe(id, 'waiting', 'waiting')
  const pc = await f.open('desktop', { id, token })
  let sent = 0
  for (let i = 0; i < 8; i++) sent += (await f.notify(pc, 'waiting')).length
  assert.equal(sent, 5)
  assert.deepEqual(await f.notify(pc, 'admin'), ['admin'])
})

pushTest('nothing is sent while a phone shows the page', async (f) => {
  const { id, token } = await f.enroll()
  await f.subscribe(id, 'waiting', 'one')
  const pc = await f.open('desktop', { id, token })
  assert.equal(pc.frames[0].push, true)
  const phone = await f.open('browser', { id, beats: true })
  assert.deepEqual(phone.frames, [{ kind: 'joined', beats: true, push: true }])
  assert.deepEqual(await f.notify(pc, 'waiting'), [])
  pc.send('{"kind":"settled","type":"waiting"}')
  await f.settle(pc)
  phone.send('{"kind":"visible","visible":false}')
  await f.settle(phone)
  assert.deepEqual(await f.notify(pc, 'waiting'), ['one'])
  phone.send('{"kind":"visible","visible":true}')
  await f.settle(phone)
  assert.deepEqual(await f.notify(pc, 'waiting'), [])
  pc.send('{"kind":"settled","type":"waiting"}')
  await f.settle(pc)
  const left = once(phone, 'close')
  phone.close()
  await left
  await f.settle(pc)
  assert.deepEqual(await f.notify(pc, 'waiting'), ['one'])
})

pushTest('a notification kept back is sent if the phone hides or leaves soon after', async (f, t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { id, token } = await f.enroll()
  await f.subscribe(id, 'waiting', 'waiting')
  await f.subscribe(id, 'admin', 'admin')
  const pc = await f.open('desktop', { id, token })
  const tab = random()
  const sent = () => f.sent.splice(0).map(({ url }) => url.split('/').at(-1)).sort()
  let phone = await f.open('browser', { id, tab, beats: true })
  const visible = async (value) => {
    phone.send(JSON.stringify({ kind: 'visible', visible: value }))
    await f.settle(phone)
    return sent()
  }
  assert.deepEqual(await f.notify(pc, 'waiting'), [])
  assert.deepEqual(await f.notify(pc, 'admin'), [])
  // Only what still waits, and only once.
  pc.send('{"kind":"settled","type":"waiting"}')
  await f.settle(pc)
  assert.deepEqual(await visible(false), ['admin'])
  assert.deepEqual(await visible(true), [])
  assert.deepEqual(await visible(false), [])
  await visible(true)
  // Answering one chat cannot cancel another chat's deferred alert.
  const first = random(), second = random()
  for (const notice of [first, second]) pc.send(JSON.stringify({ kind: 'notify', type: 'waiting', notice }))
  pc.send(JSON.stringify({ kind: 'settled', type: 'waiting', notice: first }))
  await f.settle(pc)
  assert.deepEqual(await visible(false), ['waiting'])
  await visible(true)
  // An old settlement for this same chat cannot remove the next question.
  const wait = random(), newer = random()
  for (const token of [wait, newer, newer]) pc.send(JSON.stringify({ kind: 'notify', type: 'waiting', notice: first, wait: token }))
  pc.send(JSON.stringify({ kind: 'settled', type: 'waiting', notice: first, wait }))
  pc.send(JSON.stringify({ kind: 'settled', type: 'waiting', notice: first }))
  await f.settle(pc)
  assert.deepEqual(await visible(false), ['waiting'])
  await visible(true)
  // Long enough on screen to have been seen.
  assert.deepEqual(await f.notify(pc, 'waiting'), [])
  now += 41000
  assert.deepEqual(await visible(false), [])
  await visible(true)
  // The same tab comes back on a new connection and shows the page again.
  assert.deepEqual(await f.notify(pc, 'waiting'), [])
  const replaced = once(phone, 'close')
  phone = await f.open('browser', { id, tab, beats: true })
  await replaced
  await f.settle(pc)
  assert.deepEqual(sent(), [])
  // Its network is gone. The gateway notices after 30 seconds of silence.
  now += 34000
  const left = once(phone, 'close')
  phone.terminate()
  await left
  // The first one was for the replaced connection.
  while (pc.frames.filter((frame) => frame.kind === 'left').length < 2) await f.settle(pc)
  assert.deepEqual(sent(), ['waiting'])
})

test('a database error while notifying does not disconnect the PC', { timeout: 10000 }, async (t) => {
  const folder = mkdtempSync(path(tmpdir(), 'swarmterm-push-'))
  const filename = path(folder, 'remote.sqlite')
  t.after(() => rm(folder, { recursive: true, maxRetries: 10, retryDelay: 50 }))
  await t.test('gateway', async (t) => {
    const f = await fixture(t, { filename })
    const { id, token } = await f.enroll()
    const pc = await f.open('desktop', { id, token })
    const db = new DatabaseSync(filename)
    try {
      db.exec('ALTER TABLE devices RENAME TO away')
      assert.deepEqual(await f.notify(pc, 'admin'), [])
      assert.equal(pc.readyState, 1)
      assert.equal(f.events.filter((e) => e.event === 'push_failed').length, 1)
      db.exec('ALTER TABLE away RENAME TO devices')
    } finally {
      db.close()
    }
    await f.subscribe(id, 'admin', 'one')
    assert.deepEqual(await f.notify(pc, 'admin'), ['one'])
  })
})

pushTest('unknown control frames reach nobody and close nothing', async (f) => {
  const { id, token } = await f.enroll()
  const pc = await f.open('desktop', { id, token })
  const phone = await f.open('browser', { id, beats: true })
  for (const ws of [pc, phone]) {
    ws.send('{"kind":"future","value":1}')
    await f.settle(ws)
  }
  assert.deepEqual([pc, phone].flatMap((ws) => ws.frames).filter((frame) => frame.kind === 'data'), [])
  assert.deepEqual([pc.readyState, phone.readyState], [1, 1])
})

pushTest('a test reaches only the browser that asks and is limited', async (f) => {
  const { id } = await f.enroll()
  await f.subscribe(id, 'waiting', 'one')
  await f.subscribe(id, 'waiting', 'two')
  const ask = async (name) => (await f.http('push/test', { id, kind: 'waiting', endpoint: endpoint(name) })).status
  assert.equal(await ask('one'), 200)
  assert.deepEqual(f.sent.map(({ url }) => url), [endpoint('one')])
  assert.equal(await ask('three'), 404)
  f.service.status = 403
  assert.equal(await ask('one'), 502)
  for (let i = 0; i < 3; i++) await ask('one')
  assert.equal(await ask('one'), 429)
})

pushTest('without a usable key remote control works and push is not offered', async (f) => {
  const { id, token } = await f.enroll()
  assert.deepEqual(f.events.filter((e) => e.event === 'push_disabled').length, 1)
  const pc = await f.open('desktop', { id, token })
  assert.deepEqual(pc.frames, [{ kind: 'online', beats: true }])
  assert.equal((await f.http('push')).status, 403)
  assert.equal(await f.subscribe(id, 'admin', 'one'), 404)
  pc.send('{"kind":"notify","type":"admin"}')
  await f.settle(pc)
  assert.equal(pc.readyState, 1)
}, { pushKey: tmpdir() })

test('a phone revoked while the key is unusable stays unsubscribed', { timeout: 10000 }, async (t) => {
  const folder = mkdtempSync(path(tmpdir(), 'swarmterm-push-'))
  const filename = path(folder, 'remote.sqlite')
  // The gateway closes the file shortly after its server.
  t.after(() => rm(folder, { recursive: true, maxRetries: 10, retryDelay: 50 }))
  await t.test('gateway', async (t) => {
    const f = await fixture(t, { filename, pushKey: folder })
    const unpaired = await f.enroll(), revoked = await f.enroll(), kept = await f.enroll()
    const db = new DatabaseSync(filename)
    try {
      for (const { id } of [unpaired, revoked, kept])
        db.prepare('INSERT INTO push VALUES(?,?,?,?,?)').run(endpoint('one'), id, 'first', 'admin', 1)
      await f.open('desktop', { ...unpaired, paired: false })
      assert.equal((await f.http('revoke', { id: revoked.id })).status, 200)
      assert.deepEqual(db.prepare('SELECT device FROM push').all().map((row) => row.device), [kept.id])
    } finally {
      db.close()
    }
  })
})

pushTest('existing waiting subscriptions upgrade to encrypted per-chat notifications', async f => {
  const { id, token } = await f.enroll()
  await f.subscribe(id, 'waiting', 'one')
  const pc = await f.open('desktop', { id, token, paired: true })
  const keys = { p256dh: createECDH('prime256v1').generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') }
  await f.http('push/status', { id, kind: 'waiting', endpoint: endpoint('one'), keys })
  const notices = [random(), random()]
  for (const notice of notices) pc.send(JSON.stringify({ kind: 'notify', type: 'waiting', notice }))
  await f.settle(pc)
  assert.deepEqual(f.sent.map(req => req.headers.Topic), notices.map(n => n.slice(0, 32)))
  for (const req of f.sent) {
    assert.equal(req.headers['Content-Encoding'], 'aes128gcm')
    assert.ok(req.body.length > 100)
    assert.ok(!req.body.includes(id))
  }
})

pushTest('waiting and admin wait tokens go only in encrypted payloads', async f => {
  const { id, token } = await f.enroll()
  const pc = await f.open('desktop', { id, token, paired: true })
  const keys = { p256dh: createECDH('prime256v1').generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') }
  for (const type of ['waiting', 'admin']) {
    await f.subscribe(id, type, type)
    await f.http('push/status', { id, kind: type, endpoint: endpoint(type), keys })
    const notice = random(), wait = random(), next = random()
    for (const ref of [wait, wait, next, 'invalid']) pc.send(JSON.stringify({ kind: 'notify', type, notice, wait: ref }))
    await f.settle(pc)
    const sent = f.sent.splice(0)
    assert.equal(sent.length, 3)
    assert.equal(sent[0].headers.Topic, sent[1].headers.Topic)
    assert.notEqual(sent[0].headers.Topic, sent[2].headers.Topic)
    for (const { body, headers } of sent) {
      assert.equal(headers['Content-Encoding'], 'aes128gcm')
      assert.ok(body.length > 200)
      for (const value of [id, wait, next, notice]) {
        assert.ok(!body.includes(value))
        assert.ok(!JSON.stringify(headers).includes(value.slice(0, 32)))
        assert.ok(!JSON.stringify(f.events).includes(value))
      }
    }
  }
})

test('the service worker shows a fixed text and opens only its own page', async () => {
  const source = readFileSync(new URL('../web/public/sw.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /caches|importScripts|'fetch'/)
  function worker(kind, pages = []) {
    const handlers = {}, shown = [], opened = []
    const self = {
      registration: {
        scope: origin + '/notify/' + kind + '/',
        showNotification: async (title, options) => void shown.push({ title, ...options }),
      },
      clients: { matchAll: async () => pages, openWindow: async (url) => void opened.push(url) },
      addEventListener: (name, run) => { handlers[name] = run },
    }
    vm.runInNewContext(source, { self, URL, MessageChannel, setTimeout, clearTimeout })
    const fire = async (name, event = {}) => {
      let done
      handlers[name]({ ...event, waitUntil: (promise) => { done = promise } })
      await done
    }
    return { fire, shown, opened, handlers }
  }
  const admin = worker('admin'), waiting = worker('waiting')
  await admin.fire('push', { data: { text: () => 'ignored' } })
  await waiting.fire('push')
  assert.deepEqual([admin, waiting].map(({ shown }) => [shown.length, shown[0].title, shown[0].tag]),
    [[1, 'Admin request', 'admin'], [1, 'Agent needs input', 'waiting']])
  assert.deepEqual([admin.shown[0].icon, admin.shown[0].badge], ['/icon-192.png', '/badge-96.png'])
  assert.deepEqual(Object.keys(admin.handlers), ['install', 'push', 'notificationclick'])
  let closed = 0, focused = 0
  const click = { notification: { close: () => closed++ } }
  await admin.fire('notificationclick', click)
  assert.deepEqual(admin.opened, ['/'])
  const page = (path) => ({ url: origin + path, focus: async () => void focused++ })
  const open = worker('admin', [page('/signed-out.html'), page('/')])
  await open.fire('notificationclick', click)
  assert.deepEqual([closed, focused, open.opened], [2, 1, []])
  const data = { pc: random(), notice: random(), url: 'https://other.invalid' }
  const input = '#input=' + data.pc + '.' + data.notice
  await waiting.fire('push', { data: { json: () => data } })
  assert.equal(waiting.shown[1].tag, data.notice)
  const tap = { notification: { close() {}, data: waiting.shown[1].data } }
  await waiting.fire('notificationclick', tap)
  assert.deepEqual(waiting.opened, ['/' + input])
  const messages = []
  const warm = worker('waiting', [
    { ...page('/'), postMessage: (m, ports) => m.checkInput ? ports[0].postMessage('ready') : messages.push('wrong tab') },
    { ...page('/'), postMessage: (m, ports) => m.checkInput === data.pc ? ports[0].postMessage('matching') : messages.push(m.input) },
  ])
  await warm.fire('notificationclick', tap)
  assert.deepEqual(messages, [input])
  assert.deepEqual(warm.opened, [])
  for (const kind of ['waiting', 'admin']) {
    const signal = []
    const live = worker(kind, [
      { ...page('/signed-out.html'), postMessage: () => signal.push('wrong page') },
      { ...page('/'), postMessage: m => signal.push([live.shown.length, m.checkWaits]) },
    ])
    const wait = random(), next = random()
    for (const token of [wait, next]) await live.fire('push', { data: { json: () => ({ ...data, wait: token }) } })
    assert.deepEqual(signal, [[1, data.pc], [2, data.pc]])
    assert.deepEqual(live.shown.map(n => n.tag), [wait, next].map(token => kind + ':' + data.pc + ':' + token))
    assert.deepEqual({ ...live.shown[0].data }, {
      pc: data.pc, wait, ...(kind === 'waiting' && { notice: data.notice }),
    })
    assert.equal(live.shown[0].body.includes('open chat'), kind === 'waiting')
    await live.fire('push', { data: { json: () => ({ pc: data.pc, wait: 'invalid' }) } })
    assert.equal(live.shown.length, 3)
    assert.equal(live.shown[2].tag, kind)
    assert.equal(signal.length, 2)
  }
})
