import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { WebSocket } from '../gateway/boot-ws.mjs'
import { channel, importSecret, random } from '../../src/remote/channel.ts'
import { gateway } from '../gateway/relay.mjs'
import { startLink } from './link.mjs'

test('boot link rejects enrollment and third-party destinations', () => {
  assert.throws(() => startLink({ device: { id: random(), token: random() } }))
  assert.throws(() => startLink({ device: {}, origin: 'https://other.invalid' }), /Invalid gateway/)
})

test('boot link authenticates a paired phone, polls, fences stale replies and reconnects', { timeout: 30000 }, async t => {
  const origin = 'https://phone.invalid'
  const server = gateway({ origin, filename: ':memory:', authenticate: () => ({ owner: 'demo', expires: Date.now() + 60000 }), log() {} })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const host = '127.0.0.1:' + server.address().port
  const local = 'http://' + host
  const device = { id: random(), token: random(), secret: random() }
  const sockets = new Set()
  let worker
  t.after(() => {
    worker?.close()
    for (const ws of sockets) ws.terminate()
    server.close()
  })
  async function open(path) {
    const ws = new WebSocket('ws://' + host + '/ws/' + path, { origin: path === 'desktop' ? 'http://tauri.localhost' : origin })
    sockets.add(ws)
    const received = [], waiting = []
    ws.on('message', raw => {
      const m = JSON.parse(raw.toString())
      if (waiting.length) waiting.shift()(m)
      else received.push(m)
    })
    ws.next = () => received.length ? Promise.resolve(received.shift()) : new Promise(resolve => waiting.push(resolve))
    await once(ws, 'open')
    return ws
  }
  const setup = await open('desktop')
  const enroll = random()
  setup.send(JSON.stringify({ id: device.id, token: device.token, enroll }))
  assert.equal((await setup.next()).kind, 'pending')
  const res = await fetch(local + '/api/enroll', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ id: enroll }) })
  assert.equal(res.status, 200)
  const pending = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const initial = Promise.withResolvers()
  const again = Promise.withResolvers()
  const closing = Promise.withResolvers()
  let polls = 0, online = 0
  worker = startLink({
    device, origin: local,
    onStatus(status) { if (status === 'online') (++online === 1 ? initial : again).resolve() },
    watch: () => [{ id: 'inventory', workspaces: [] }, { id: 'content', count: ++polls }],
    async execute(q, active) {
      if (q.op === 'malformed') return { id: q.id, error: {} }
      if (q.op === 'close') closing.resolve(active)
      if (q.op === 'hold') {
        entered.resolve(active)
        await pending.promise
      }
      return { id: q.id, ok: true }
    },
  })
  async function join() {
    const ws = await open('browser')
    ws.send(JSON.stringify({ id: device.id, take: true }))
    assert.equal((await ws.next()).kind, 'joined')
    const pc = (await ws.next()).value
    const phone = random()
    const link = await channel(await importSecret(device.secret), pc, phone, false)
    const send = async q => ws.send(await link.seal(q))
    const read = async () => link.open((await ws.next()).value)
    ws.send(phone)
    await send({ id: 'hello', replacement: random() })
    assert.deepEqual(await read(), { id: 'ready' })
    return { ws, send, read }
  }
  await initial.promise
  const first = await join()
  await first.send({ op: 'watch', id: 'sub' })
  for (const id of ['inventory', 'content', 'sub', 'content']) assert.equal((await first.read()).id, id)
  await first.send({ op: 'hold', id: 'old' })
  const alive = await entered.promise
  assert.ok(alive())
  const next = await join()
  assert.equal(alive(), false)
  pending.resolve()
  const req = { id: 'new', op: 'status' }
  await next.send(req)
  assert.deepEqual(await next.read(), { id: 'new', ok: true })
  await next.send(req)
  await again.promise
  const last = await join()
  await last.send({ id: 'bad', op: 'malformed' })
  assert.equal(typeof (await last.read()).error, 'string')
  await last.send(req)
  assert.deepEqual(await last.read(), { id: 'new', ok: true })
  await last.send({ id: 'final', op: 'close' })
  const current = await closing.promise
  assert.ok(current())
  worker.close()
  assert.equal(current(), false)
})

test('boot link stops on gateway revocation', { timeout: 10000 }, async t => {
  const server = gateway({ origin: 'https://phone.invalid', filename: ':memory:', authenticate() {}, log() {} })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const revoked = Promise.withResolvers()
  const worker = startLink({
    device: { id: random(), token: random(), secret: random() },
    origin: 'http://127.0.0.1:' + server.address().port,
    onRevoked: revoked.resolve,
  })
  t.after(() => { worker.close(); server.close() })
  await revoked.promise
})
