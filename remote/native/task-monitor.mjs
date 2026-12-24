// Real debug runner and ConPTY sessions, paired through the loopback relay.
// Keep all assertions in the harness. Never print pane or phone contents.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { button } from './catalog.mjs'

async function pane(page, cwd, ids) {
  const id = randomUUID()
  const result = await page.evaluate(async ({ id, cwd }) => {
    const { createTerminal } = await import('/src/tauri/terminal.ts')
    return createTerminal(id, { cwd, cols: 120, rows: 24, shellId: 'cmd' }, () => {})
  }, { id, cwd })
  assert(result.ok && result.spawnId)
  ids.push(id)
  return line => page.evaluate(async ({ id, generation, line }) => {
    const { writeTerminalChecked } = await import('/src/tauri/terminal.ts')
    await writeTerminalChecked(id, generation, line + '\r')
  }, { id, generation: result.spawnId, line })
}

function bytes(value) {
  const match = value.match(/^(\d+(?:[.,]\d+)?) (B|KiB|MiB|GiB|TiB)$/)
  assert(match)
  return Number(match[1].replace(',', '.')) * 1024 ** ['B', 'KiB', 'MiB', 'GiB', 'TiB'].indexOf(match[2])
}

async function checkReadings(dialog, row, queueId, script) {
  await dialog.getByText('1 running', { exact: true }).waitFor()
  await dialog.getByText('0 waiting', { exact: true }).waitFor()
  const task = dialog.getByRole('listitem')
  await task.getByText('Test #1', { exact: true }).waitFor()
  await task.getByText('Running', { exact: true }).waitFor()
  // The first CPU read primes the Windows delta. The runner also needs
  // a heartbeat before it can report its own job's private bytes.
  await dialog.getByText(/^\d+(?:[.,]\d+)?%$/).waitFor()
  await task.getByText(/^Private memory · \d/).waitFor()
  const metric = label => dialog.locator('.task-metric').filter({ hasText: label }).locator('strong').innerText()
  const cpu = Number((await metric('CPU usage')).replace(',', '.').replace(/%$/, ''))
  assert(cpu >= 0 && cpu <= 100)
  const [used, total] = (await metric('Physical RAM used')).split(' of ').map(bytes)
  assert(used > 0 && total >= used)
  const [allocated, capacity] = (await metric('Logical CPUs allocated')).split(' of ').map(Number)
  assert(allocated > 0 && allocated === row.cpus.length && capacity >= allocated)
  const detail = await task.innerText()
  assert(detail.includes(allocated + (allocated === 1 ? ' logical CPU' : ' logical CPUs')))
  const memory = detail.match(/Private memory · (.+) \((\d+)s ago\)/)
  assert(memory && bytes(memory[1]) > 0 && Number(memory[2]) < 10)
  assert.equal(await dialog.getByRole('alert').count(), 0)
  const markup = (await dialog.innerHTML()).toLowerCase()
  for (const secret of [row.cwd, row.id, queueId, script])
    assert(!markup.includes(secret.toLowerCase()))
  assert.doesNotMatch(markup, /\b[a-z]:[\\/]|\\\\|\bpid\b|swarmterm_task_|swarmterm-task\.exe/)
}

export async function checkTaskMonitor({ page, mobile, cwd, queueId, hosted, step, until }) {
  assert.match(queueId, /^[0-9a-f]{64}$/)
  const path = name => join(cwd, name)
  const script = 'monitor-' + randomUUID() + '.cmd'
  const ids = []
  const runner = '"%SWARMTERM_TASK_RUNNER%"'
  const wait = name => until(() => existsSync(path(name)))
  await writeFile(path(script), [
    '@echo off',
    'echo ready>monitor-ready',
    ':wait',
    'if exist monitor-release exit /b 0',
    '%SystemRoot%\\System32\\ping.exe -n 2 127.0.0.1 >nul',
    'goto wait',
  ].join('\r\n') + '\r\n')

  step(hosted ? 'open two hosted task panes' : 'open two local task panes')
  await page.evaluate(async enabled => {
    const { setTerminalHostSettings } = await import('/src/tauri/terminal-host.ts')
    await setTerminalHostSettings({ enabled })
  }, hosted)
  try {
    const submit = await pane(page, cwd, ids)
    const inspect = await pane(page, cwd, ids)
    const status = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('terminal_host_status'))
    assert.equal(status.enabled, hosted)
    assert.equal(status.connected, hosted)
    assert(!status.error && !status.priorityUnsupported)
    step('verify both panes use the disposable queue before running any task')
    const guard = 'if defined SWARMTERM_TASK_TEST_DIR if "%SWARMTERM_TASK_QUEUE_ID%"=="' + queueId + '" echo ok>'
    await submit(guard + 'verified-first')
    await inspect(guard + 'verified-second')
    await Promise.all([wait('verified-first'), wait('verified-second')])
    async function snapshot(name) {
      await inspect(runner + ' -Status -Json > ' + name + '.json && echo done>' + name + '.ready')
      await wait(name + '.ready')
      const result = JSON.parse(await readFile(path(name + '.json'), 'utf8'))
      assert.equal(result.queueId, queueId)
      return result.entries
    }

    step('start one bounded test job and query it from the second pane')
    await submit(runner + ' -Kind test -MaxRunMinutes 1 -Run "' + script + '" >monitor.log 2>&1 && echo ok>monitor-finished')
    await wait('monitor-ready')
    const entries = await snapshot('monitor-live')
    assert.equal(entries.length, 1)
    const [row] = entries
    assert.equal(row.kind, 'test')
    assert.equal(row.state, 'running')
    assert.match(row.id, /^\d+-\d+$/)
    assert.equal(row.cwd.toLowerCase(), cwd.toLowerCase())
    step('check anonymous Tasks row, PC utilization and fresh job memory on paired phone')
    await button(mobile, 'Tasks').tap()
    const dialog = mobile.getByRole('dialog', { name: 'Tasks', exact: true })
    await checkReadings(dialog, row, queueId, script)

    step('release task and verify both phone and second pane return to empty')
    await writeFile(path('monitor-release'), 'ok')
    await wait('monitor-finished')
    assert.deepEqual(await snapshot('monitor-empty'), [])
    await dialog.getByText('No running or waiting tasks.', { exact: true }).waitFor()
    assert.equal(await dialog.getByRole('listitem').count(), 0)
    await button(dialog, 'Close tasks').tap()
    await dialog.waitFor({ state: 'detached' })
  } finally {
    await page.evaluate(async ids => {
      const { killTerminal } = await import('/src/tauri/terminal.ts')
      await Promise.all(ids.map(id => killTerminal(id)))
    }, ids)
  }
}
