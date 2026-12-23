import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { connectPipe } from './host-pipe.mjs'
import { session, openHost, launchIdentity, paneEnvironment, pipeName } from './host.mjs'

test('boot host pipe identifies both Windows owner and data directory', () => {
  assert.equal(pipeName('S-1','C:\\A'), pipeName('S-1','c:\\a'))
  assert.notEqual(pipeName('S-1','A'), pipeName('S-2','A'))
  assert.notEqual(pipeName('S-1','A'), pipeName('S-1','B'))
})

test('boot host uses only the profile selected by the supervisor and rechecks it on launch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'boot-profile-'))
  const inherited = { Path: 'system', Codex_Home: 'stale', CLAUDE_CONFIG_DIR: 'stale',
    OPENAI_API_KEY: 'test', ANTHROPIC_AUTH_TOKEN: 'test' }
  try {
    for (const [agent, key] of [['codex', 'CODEX_HOME'], ['claude-code', 'CLAUDE_CONFIG_DIR']]) {
      assert.deepEqual(await paneEnvironment(agent, {}, inherited), { Path: 'system' })
      assert.deepEqual(await paneEnvironment(agent, { [key]: dir }, inherited), { Path: 'system', [key]: dir })
      await assert.rejects(paneEnvironment(agent, { [key]: join(dir, 'missing') }, inherited))
      await assert.rejects(paneEnvironment(agent, { [key]: 'relative' }, inherited))
    }
    await assert.rejects(paneEnvironment('codex', { CLAUDE_CONFIG_DIR: dir }, inherited))
    await assert.rejects(paneEnvironment('claude-code', { OPENAI_API_KEY: 'test' }, inherited))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('boot host rolls back a desktop resize and replays the same checked generation', {
  skip: process.platform !== 'win32' || !process.env.SW_TEST_HOST, timeout: 60000,
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'boot-host-'))
  let host, output = '', exited = false
  const options = { dataDir, hostExe: process.env.SW_TEST_HOST, version: '0.0.0',
    onData: (_id, _gen, bytes) => { output += bytes.toString() },
    onDisconnect: () => { output += 'DISCONNECTED' }, onExit: () => { exited = true } }
  const pane = { terminalId: randomUUID(), cwd: dataDir, shell: process.execPath,
    args: ['-e', 'console.log("ready");process.stdin.on("data",b=>{if(b.includes("quit"))process.exit(); console.log("got="+b)})'],
    cols: 100, rows: 24, sessionId: randomUUID(), agentId: 'fixture' }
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
    await until(() => output.includes('ready'))
    await assert.rejects(host.write(pane.terminalId, randomUUID(), 'no'))
    await host.write(pane.terminalId, spawnId, 'sample\r')
    await until(() => output.includes('got=sample'))
    host.close()
    // Simulate the desktop's provisional attachment, then lose the
    // desktop before it acknowledges takeover.
    const hostDir = join(dataDir, 'host')
    const dir = join(hostDir, (await readdir(hostDir))[0])
    const ep = JSON.parse(await readFile(join(dir, 'host-endpoint.json'), 'utf8'))
    const desktop = session(connectPipe(ep, join(dir, 'swarmterm-host.exe')), options)
    try {
      await desktop.send('hello', { token: ep.token, proto: [1] })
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
    await assert.rejects(host.ensure({ ...pane, sessionId: randomUUID() }))
    assert.deepEqual(await host.ensure(pane), { spawnId })
    await until(() => output.includes('got=sample'))
    assert.deepEqual(order.slice(0, 2), [[pane.terminalId, spawnId, 49, 14], 'data'])
    await host.write(pane.terminalId, spawnId, 'quit\r')
    await until(() => exited)
    assert.ok(!output.includes('DISCONNECTED'))
  } finally {
    host?.close()
    const base = join(dataDir, 'host')
    for (const name of await readdir(base)) {
      const dir = join(base, name)
      const ep = JSON.parse(await readFile(join(dir, 'host-endpoint.json'), 'utf8'))
      // Only our dedicated test host, identified by its exact staged path.
      const { execFileSync } = await import('node:child_process')
      execFileSync('powershell.exe', ['-NoProfile', '-Command',
        '$p=Get-Process -Id $env:FIXTURE_PID; if ($p.Path -eq $env:FIXTURE_EXE) { $p.Kill(); $p.WaitForExit() }'],
        { windowsHide: true, env: { ...process.env, FIXTURE_PID: String(ep.pid), FIXTURE_EXE: join(dir, 'swarmterm-host.exe') } })
    }
    await rm(dataDir, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('Codex adoption tolerates both isolation probe transitions only for the same resume', () => {
  const pane = { agentId: 'codex', sessionId: randomUUID(), cwd: tmpdir(), shell: 'codex.exe',
    env: { CODEX_HOME: tmpdir() }, meta: { accountId: 'owner' } }
  const resume = ['resume', pane.sessionId]
  const isolated = ['--no-daemon', ...resume]
  for (const [before, after] of [[resume, isolated], [isolated, resume]]) {
    const original = launchIdentity({ ...pane, args: before })
    assert.equal(launchIdentity({ ...pane, args: after }), original)
    for (const changed of [{ sessionId: randomUUID() }, { shell: 'other.exe' }, { cwd: 'other' },
      { meta: { accountId: 'other' } }, { env: {} }, { args: [...after, '--other'] }, { args: ['resume', randomUUID()] }]) {
      assert.notEqual(launchIdentity({ ...pane, args: after, ...changed }), original)
    }
  }
})
