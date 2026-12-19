import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { connect } from 'node:net'
import { WebSocket } from 'ws'
import { gateway, random } from './relay.mjs'

test(
  'enrollment, ownership, encrypted frame forwarding, recipient expiry, logout and revocation',
  { timeout: 10000 },
  async (t) => {
    const origin = 'https://swarmterm.rudelbruder.de'
    const users = {
      a: { owner: 'first', expires: Date.now() + 60000 },
      b: { owner: 'second', expires: Date.now() + 60000 },
    }
    const api = gateway({ origin, filename: ':memory:', authenticate: (r) => users[r.headers.cookie] })
    api.listen(0, '127.0.0.1')
    await once(api, 'listening')
    const host = '127.0.0.1:' + api.address().port
    const sockets = []
    t.after(() => {
      for (const socket of sockets) socket.terminate()
      api.close()
    })
    function socket(desktop, cookie = 'a', from = desktop ? 'http://tauri.localhost' : origin) {
      const ws = new WebSocket('ws://' + host + '/ws/' + (desktop ? 'desktop' : 'browser'), {
        origin: from,
        headers: { cookie },
      })
      sockets.push(ws)
      return ws
    }
    const http = (path, cookie, id) =>
      fetch('http://' + host + '/api/' + path, {
        method: id ? 'POST' : 'GET',
        headers: { origin, cookie, 'Content-Type': 'application/json' },
        body: id ? JSON.stringify({ id }) : undefined,
      })
    const msg = (ws) => once(ws, 'message').then(([data]) => JSON.parse(data))
    const id = random(),
      token = random(),
      enroll = random()
    await assert.rejects(once(socket(false, 'missing'), 'open'), /Unexpected server response: 401/)
    for (const desktop of [false, true]) {
      const denied = socket(desktop, 'a', 'https://other.invalid')
      await assert.rejects(once(denied, 'open'), /Unexpected server response: 403/)
    }
    const unknown = new WebSocket('ws://' + host + '/ws/unknown', { origin })
    sockets.push(unknown)
    await assert.rejects(once(unknown, 'open'), /Unexpected server response: 404/)
    const register = socket(true)
    await once(register, 'open')
    register.send(JSON.stringify({ id, token, enroll }))
    assert.equal((await msg(register)).kind, 'pending')
    assert.equal((await http('enroll', 'a', enroll)).status, 200)
    assert.equal((await http('enroll', 'a', enroll)).status, 404)
    assert.deepEqual(await (await http('devices', 'b')).json(), [])
    assert.equal((await http('revoke', 'b', id)).status, 404)
    const pc = socket(true)
    await once(pc, 'open')
    pc.send(JSON.stringify({ id, token }))
    assert.equal((await msg(pc)).kind, 'online')
    const other = socket(false, 'b')
    await once(other, 'open')
    other.send(JSON.stringify({ id }))
    assert.equal((await once(other, 'close'))[0], 4004)
    const idle = socket(false)
    await once(idle, 'open')
    const attached = msg(pc)
    idle.send(JSON.stringify({ id }))
    assert.equal((await msg(idle)).kind, 'joined')
    assert.equal((await attached).kind, 'joined')
    const received = []
    idle.on('message', (frame) => received.push(frame))
    const detached = msg(pc)
    const expired = once(idle, 'close')
    const clock = t.mock.method(Date, 'now', () => users.a.expires)
    pc.send('update after expiry')
    await expired
    assert.deepEqual(received, [])
    assert.equal((await detached).kind, 'left')
    clock.mock.restore()

    const phone = socket(false)
    await once(phone, 'open')
    const joined = msg(pc)
    phone.send(JSON.stringify({ id }))
    assert.equal((await msg(phone)).kind, 'joined')
    assert.equal((await joined).kind, 'joined')
    phone.send('ciphertext')
    assert.deepEqual(await msg(pc), { kind: 'data', value: 'ciphertext' })
    pc.send('reply')
    assert.equal((await msg(phone)).value, 'reply')
    const closed = once(phone, 'close')
    assert.equal((await http('logout', 'a', id)).status, 200)
    await closed
    users.a.expires = Date.now() + 60000
    const gone = once(pc, 'close')
    assert.equal((await http('revoke', 'a', id)).status, 200)
    await gone
    assert.deepEqual(await (await http('devices', 'a')).json(), [])
  },
)

test('rejected upgrade releases the server socket even when the client stays open', { timeout: 5000 }, async (t) => {
  const origin = 'https://remote.invalid'
  const api = gateway({ origin, filename: ':memory:', authenticate: () => undefined })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  const accepted = once(api, 'connection')
  const client = connect({ host: '127.0.0.1', port: api.address().port, allowHalfOpen: true })
  t.after(() => {
    client.destroy()
    api.close()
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
