import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { openHost, pipeName } from './host.mjs'

test('boot host pipe identifies both Windows owner and data directory', () => {
  assert.equal(pipeName('S-1','C:\\A'), pipeName('S-1','c:\\a'))
  assert.notEqual(pipeName('S-1','A'), pipeName('S-2','A'))
  assert.notEqual(pipeName('S-1','A'), pipeName('S-1','B'))
})

test('boot host creates, detaches and replays a checked generation', {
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
    output = ''
    host = await openHost(options)
    await assert.rejects(host.ensure({ ...pane, sessionId: randomUUID() }))
    assert.deepEqual(await host.ensure(pane), { spawnId })
    await until(() => output.includes('got=sample'))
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
