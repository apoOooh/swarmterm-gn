import test from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { phone } from '../gateway/mobile-fixture.mjs'

// A real native PTY, no provider account. A submission counts only if
// bracketed paste reached the CLI and a separate Enter followed the redraw.
const stub = String.raw`
const fs = require('node:fs')
fs.appendFileSync('starts', '1')
process.stdin.setRawMode(true)
let input = ''
function render(text) {
  const rule = '─'.repeat(78)
  process.stdout.write('\x1b[?2004h\x1b[2J\x1b[H' + (process.argv[2] === 'codex'
    ? '› ' + text + '\r\n  95% context left\x1b[1;3H'
    : rule + '\r\n❯ ' + text + '\r\n' + rule + '\r\n? for shortcuts\x1b[2;3H'))
}
render('')
process.stdin.on('data', bytes => {
  input += bytes.toString()
  const paste = '\x1b[200~hello\x1b[201~'
  if (input === paste) render('hello')
  if (input === paste + '\r') {
    fs.appendFileSync('submitted', 'hello')
    process.stdout.write('\x1b[2J\x1b[HFixture submitted')
  }
})
`

async function cleanup(dataDir) {
  const base = join(dataDir, 'host')
  for (const name of await readdir(base).catch(() => [])) {
    const dir = join(base, name)
    const ep = JSON.parse(await readFile(join(dir, 'host-endpoint.json'), 'utf8'))
    assert.ok(Number.isSafeInteger(ep.pid) && ep.pid > 0)
    execFileSync(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-Command',
        '$p=Get-Process -Id $env:FIXTURE_PID -ErrorAction SilentlyContinue; if ($p -and $p.Path -eq $env:FIXTURE_EXE) { $p.Kill(); $p.WaitForExit() }'],
      { windowsHide: true, env: { ...process.env, FIXTURE_PID: String(ep.pid), FIXTURE_EXE: join(dir, 'swarmterm-host.exe') } })
  }
  await rm(dataDir, { recursive: true, force: true, maxRetries: 5 })
}

for (const agentId of ['codex', 'claude-code']) test('boot phone reads a reattached CLI and submits a verified prompt for ' + agentId, {
  timeout: 90000, skip: process.platform !== 'win32' || !process.env.SW_TEST_HOST || !process.env.SW_TEST_RUNTIME,
}, async t => {
  const { startWorker } = await import(pathToFileURL(process.env.SW_TEST_RUNTIME).href)
  const dataDir = await mkdtemp(join(tmpdir(), 'boot-phone-'))
  const cli = join(dataDir, 'fixture.cjs')
  await writeFile(cli, stub)
  const pane = { terminalId: randomUUID(), sessionId: randomUUID(), workspaceId: randomUUID(),
    workspaceName: 'Boot fixture', name: 'Remote access', cols: 80, rows: 24,
    agentId, shell: process.execPath, cwd: dataDir, args: [cli, agentId] }
  const browser = await chromium.launch()
  let worker
  const stop = () => { worker?.close(); worker = undefined }
  try {
    await t.test('authenticated relay and phone', async sub => {
      const { page } = await phone(sub, browser, {
        async pairedWorker(connection) {
          const start = () => startWorker({ ...connection, dataDir, hostExe: process.env.SW_TEST_HOST,
            version: '0.0.0', panes: [pane] }, () => {}, () => {})
          worker = await start()
          for (let n = 0; n < 100; ++n) {
            if (await readFile(join(dataDir, 'starts'), 'utf8').catch(() => '')) break
            await sleep(100)
          }
          assert.equal(await readFile(join(dataDir, 'starts'), 'utf8'), '1')
          stop()
          worker = await start()
          for (let n = 0; n < 100; ++n) {
            const list = await (await fetch(connection.origin + '/api/devices')).json()
            if (list.some(d => d.online)) break
            await sleep(100)
          }
          return { close: stop }
        },
      })
      await page.getByText('Remote access', { exact: true }).tap()
      await page.getByText(agentId === 'codex' ? /95% context left/ : /for shortcuts/).first().waitFor()
      await page.getByLabel('Message ' + agentId).fill('hello')
      await page.getByRole('button', { name: 'Send', exact: true }).tap()
      await page.getByText(/Fixture submitted/).first().waitFor()
      assert.equal(await readFile(join(dataDir, 'submitted'), 'utf8'), 'hello')
      assert.equal(await readFile(join(dataDir, 'starts'), 'utf8'), '1')
    })
  } finally {
    stop()
    await browser.close()
    await cleanup(dataDir)
  }
})
