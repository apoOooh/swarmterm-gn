import test from 'node:test'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { connectPipe } from './host-pipe.mjs'
import { session, openHost, launchIdentity, paneEnvironment, pipeName } from './host.mjs'
import { reservePort } from './mcp-port.mjs'
import { stageHost, stopHost } from './test-host.mjs'

test('an idle frozen host loses only the bridge after a single unanswered list probe', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const child = new EventEmitter()
  const requests = []
  let kills = 0, losses = 0
  child.kill = () => kills++
  child.stdout = new PassThrough()
  child.stdin = new PassThrough()
  child.stdin.on('data', frame => requests.push(JSON.parse(frame.subarray(5)).op))
  const link = session(child, { onDisconnect: () => losses++ })
  t.mock.timers.tick(30000)
  assert.deepEqual(requests, [])
  link.enable()
  t.mock.timers.tick(10000)
  t.mock.timers.tick(14000)
  assert.deepEqual(requests, ['list'])
  assert.equal(losses, 0)
  t.mock.timers.tick(1000)
  assert.deepEqual([kills, losses], [1, 1])
  link.close()
  t.mock.timers.tick(30000)
  assert.deepEqual(requests, ['list'])
  assert.deepEqual([kills, losses], [1, 1])
})

test('boot host pipe identifies both Windows owner and data directory', () => {
  assert.equal(pipeName('S-1','C:\\A'), pipeName('S-1','c:\\a'))
  assert.notEqual(pipeName('S-1','A'), pipeName('S-2','A'))
  assert.notEqual(pipeName('S-1','A'), pipeName('S-1','B'))
})

test('boot host rechecks the profile on launch and its own values win in any spelling', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'boot-profile-'))
  const own = { SWARMTERM_SESSION: 'new' }
  const env = { Path: 'system', CODEX_HOME: dir, Swarmterm_Session: 'stale' }
  try {
    assert.deepEqual(await paneEnvironment({ env, profile: dir }, own), { Path: 'system', CODEX_HOME: dir, ...own })
    assert.deepEqual(await paneEnvironment({ env, profile: null }, own), { Path: 'system', CODEX_HOME: dir, ...own })
    await assert.rejects(paneEnvironment({ env, profile: join(dir, 'missing') }, own))
    await assert.rejects(paneEnvironment({ env, profile: 'relative' }, own))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('the reserved port answers at once, is reused, and is free for the desktop afterwards', async t => {
  const first = await reservePort()
  assert.equal((await fetch('http://127.0.0.1:' + first.port + '/mcp', { method: 'POST', body: 'x' })).status, 503)
  const other = await reservePort(first.port)
  t.after(() => other.close())
  assert.notEqual(other.port, first.port)
  await first.close()
  const again = await reservePort(first.port)
  assert.equal(again.port, first.port)
  await again.close()
  const desktop = createServer().listen(first.port, '127.0.0.1')
  await new Promise((resolve, reject) => desktop.once('listening', resolve).once('error', reject))
  desktop.close()
})

test('boot host rolls back a desktop resize and replays the same checked generation', {
  skip: process.platform !== 'win32' || (!process.env.CI && !process.env.SW_TEST_HOST), timeout: 60000,
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'boot-host-'))
  let host, output = '', exited = false
  const hostDir = await stageHost(dataDir)
  const options = { hostDir, mcp: true,
    onData: (_id, _gen, bytes) => { output += bytes.toString() },
    onDisconnect: () => { output += 'DISCONNECTED' }, onExit: () => { exited = true } }
  const pane = { terminalId: randomUUID(), cwd: dataDir, shell: process.execPath,
    args: ['-e', 'console.log("ready "+process.env.SWARMTERM_MCP_URL+" "+process.env.TERM);process.stdin.on("data",b=>{if(b.includes("quit"))process.exit(); console.log("got="+b)})'],
    cols: 100, rows: 24, sessionId: randomUUID(), agentId: 'fixture',
    env: { SystemRoot: process.env.SystemRoot, TERM: 'fixture-term', swarmterm_session: 'stale' } }
  const until = async check => {
    for (let i = 0; i < 80; ++i) {
      if (check()) return
      await sleep(100)
    }
    assert.fail('Missing host event')
  }
  try {
    host = await openHost(options)
    const { spawnId } = await host.ensure(pane)
    await until(() => output.includes('fixture-term'))
    const url = output.match(/ready (http:\/\/127\.0\.0\.1:\d+\/mcp)/)[1]
    assert.equal((await fetch(url)).status, 503)
    await assert.rejects(host.write(pane.terminalId, randomUUID(), 'no'))
    await host.write(pane.terminalId, spawnId, 'sample\r')
    await until(() => output.includes('got=sample'))
    await host.close()
    await assert.rejects(fetch(url))
    // Simulate the desktop's provisional attachment, then lose the
    // desktop before it acknowledges takeover.
    const ep = JSON.parse(await readFile(join(hostDir, 'host-endpoint.json'), 'utf8'))
    const desktop = session(connectPipe(ep, join(hostDir, 'swarmterm-host.exe')), options)
    try {
      const { appState } = await desktop.send('hello', { token: ep.token, proto: [1] })
      assert.equal(appState.mcpPort, Number(new URL(url).port))
      const before = await desktop.send('attach', { terminalId: pane.terminalId })
      assert.equal(before.spawnId, spawnId)
      await desktop.send('resize', { terminalId: pane.terminalId, cols: 49, rows: 14 })
    } finally { desktop.close() }
    output = ''
    const order = []
    host = await openHost({ ...options,
      onAttach: (...args) => order.push(args),
      onData: (...args) => { order.push('data'); options.onData(...args) },
    })
    assert.equal((await fetch(url)).status, 503)
    await assert.rejects(host.ensure({ ...pane, meta: { ...pane.meta, accountId: 'other' } }))
    // The desktop recorded another session (/clear) in the same pane.
    const sessionId = randomUUID()
    assert.deepEqual(await host.ensure({ ...pane, sessionId, args: ['--resume', sessionId] }), { spawnId })
    // Another PATH after a restart does not disown the session.
    assert.deepEqual(await host.ensure({ ...pane, env: { ...pane.env, TERM: 'other' } }), { spawnId })
    await until(() => output.includes('got=sample'))
    assert.deepEqual(order.slice(0, 2), [[pane.terminalId, spawnId, 49, 14], 'data'])
    await host.write(pane.terminalId, spawnId, 'quit\r')
    await until(() => exited)
    assert.ok(!output.includes('DISCONNECTED'))
  } finally {
    await host?.close()
    await stopHost(hostDir)
    await rm(dataDir, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('a pane the phone started stays the same pane when the desktop saved it without the mark', () => {
  const pane = { agentId: 'claude-code', cwd: tmpdir(), meta: { accountId: 'a', fresh: { sessionId: 'x', workspaceId: 'recovery' } } }
  assert.equal(launchIdentity({ ...pane, meta: { accountId: 'a' } }), launchIdentity(pane))
})

test('a pane keeps its owner when its session or command line changes', () => {
  const pane = { agentId: 'codex', sessionId: randomUUID(), cwd: tmpdir(), shell: 'codex.exe',
    args: ['resume', 'x'], profile: tmpdir(), meta: { accountId: 'owner' } }
  const original = launchIdentity(pane)
  for (const same of [{ sessionId: randomUUID() }, { args: ['--no-daemon', 'resume', 'y'] }, { shell: 'updated.exe' }, { env: {} }]) {
    assert.equal(launchIdentity({ ...pane, ...same }), original)
  }
  for (const other of [{ agentId: 'claude-code' }, { cwd: 'other' }, { meta: { accountId: 'other' } }, { profile: null }]) {
    assert.notEqual(launchIdentity({ ...pane, ...other }), original)
  }
})
