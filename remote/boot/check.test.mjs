import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { WebSocketServer } from 'ws'
import { check, probeGateway } from './check.mjs'

const launches = [{ agentId: 'codex', args: ['-s', 'read-only'] }, { agentId: 'claude-code', args: [] }]
async function gateway(t, status) {
  const server = createServer((q, r) => { r.writeHead(404).end() })
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    assert.equal(req.url, '/ws/desktop')
    assert.equal(req.headers.origin, 'http://tauri.localhost')
    if (!status) return t.after(() => socket.destroy())
    if (status !== 200) return socket.end('HTTP/1.1 503 Unavailable\r\n\r\n')
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('message', () => assert.fail('Readiness must send no credentials'))
    })
  })
  t.after(() => wss.close())
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  return 'http://127.0.0.1:' + server.address().port
}
/** A host whose CLIs print what `say` returns. */
const host = (say, seen = []) => async ({ onData, onExit, onDisconnect }) => ({
  async ensure(pane) {
    seen.push(pane)
    const text = say(pane.agentId, onDisconnect)
    if (text === undefined) return
    onData(pane.terminalId, 's', Buffer.from(text))
    onExit(pane.terminalId, 's', 0)
  },
  async close() { seen.closed = true },
})

test('reports every CLI that printed its version, and starts nothing else', async t => {
  const origin = await gateway(t, 200), seen = []
  const open = host(agent => agent === 'codex' ? 'codex-cli 1.2.3\r\n' : 'node not found', seen)
  assert.deepEqual(await check({ hostDir: 'x', home: 'h', launches }, { open, origin }),
    { gateway: true, host: true, clis: [0] })
  assert(seen.closed)
  for (const pane of seen) assert.deepEqual([pane.args, pane.cwd], [['--version'], 'h'])
})

test('a gateway, host or CLI that does not answer is a finding, never a hang', async t => {
  const origin = await gateway(t, 503)
  const silent = await check({ launches }, { open: host(() => undefined), origin, limit: 50 })
  assert.deepEqual(silent, { gateway: false, host: true, clis: [] })
  const lost = await check({ launches }, { open: host((_, drop) => { drop() }), origin })
  assert.deepEqual(lost.clis, [])
  const none = await check({ launches }, { open: async () => { throw Error('no host') }, origin: 'http://127.0.0.1:1' })
  assert.deepEqual(none, { gateway: false, host: false, clis: [] })
})

test('readiness identifies the exact profile and excludes a version printed on failure', async t => {
  const origin = await gateway(t, 200)
  const launches = [{ agentId: 'codex', login: true, profile: 'work' }, { agentId: 'codex', login: false }]
  const open = async ({ onData, onExit }) => ({
    async ensure(pane) {
      onData(pane.terminalId, 's', Buffer.from('codex-cli 1.2.3'))
      onExit(pane.terminalId, 's', pane.profile === 'work' ? 1 : 0)
    },
    async close() {},
  })
  const result = await check({ launches }, { open, origin })
  assert.deepEqual(result.clis, [1])
})

test('readiness bounds a stalled upgrade and refuses unexpected destinations', async t => {
  const origin = await gateway(t, 0)
  assert.equal(await probeGateway(origin, 100), false)
  assert.equal(await probeGateway('https://example.invalid'), false)
})
