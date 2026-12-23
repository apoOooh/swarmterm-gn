// Build with the overlay documented in remote/native/README.md. Pass the
// isolated debug exe and optionally --host. The supervisor owns both panes.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { run, until } from '../remote/native/environment.mjs'

const exe = resolve(process.argv[2])
const hosted = process.argv.includes('--host')
const step = (text) => console.log('[tasks]', text)

async function exercise({ page, cwd }) {
  const ticket = randomUUID()
  const first = randomUUID()
  const second = randomUUID()
  const path = (name) => join(cwd, name)
  // The job stays alive until both observers have seen its entry. Never
  // depend on the speed of a particular desktop or render a busy loop.
  await writeFile(path('probe.cmd'), [
    '@echo off',
    'echo ' + ticket,
    'echo ' + ticket + ' 1>&2',
    'echo ok>ready',
    ':wait',
    'if exist release exit /b 7',
    '%SystemRoot%\\System32\\ping.exe -n 2 127.0.0.1 >nul',
    'goto wait',
  ].join('\r\n') + '\r\n')

  const pane = async (id) => {
    const result = await page.evaluate(async ({ id, cwd }) => {
      const { createTerminal } = await import('/src/tauri/terminal.ts')
      return createTerminal(id, { cwd, cols: 120, rows: 24, shellId: 'cmd' }, () => {})
    }, { id, cwd })
    assert.equal(result.ok, true)
    assert(result.spawnId)
    return async (line) => page.evaluate(async ({ id, generation, line }) => {
      const { writeTerminalChecked } = await import('/src/tauri/terminal.ts')
      await writeTerminalChecked(id, generation, line + '\r')
    }, { id, generation: result.spawnId, line })
  }
  const button = page.getByRole('button', { name: 'Tasks', exact: true })
  const dialog = page.getByRole('dialog', { name: 'Tasks', exact: true })
  await button.waitFor({ timeout: 60000 }).catch(async (err) => {
    console.error('desktop state', await page.evaluate(() => ({
      windows: /win/i.test(navigator.platform),
      ready: document.readyState,
      buttons: document.querySelectorAll('button').length,
      routines: !!document.querySelector('[aria-label="Routines"]'),
      tasks: !!document.querySelector('[aria-label="Tasks"]'),
      error: !!document.querySelector('vite-error-overlay'),
    })))
    throw err
  })
  await page.evaluate(async (enabled) => {
    const { setTerminalHostSettings } = await import('/src/tauri/terminal-host.ts')
    await setTerminalHostSettings({ enabled })
  }, hosted)
  step(hosted ? 'create two hosted ConPTY sessions' : 'create two local ConPTY sessions')
  const submit = await pane(first)
  const inspect = await pane(second)
  try {
    const status = await page.evaluate(async () => {
      const { getTerminalHostStatus } = await import('/src/tauri/terminal-host.ts')
      return getTerminalHostStatus()
    })
    assert.equal(status.enabled, hosted)
    assert.equal(status.connected, hosted)
    await submit('"%SWARMTERM_TASK_RUNNER%" -Kind test -MaxRunMinutes 1 -Run "probe.cmd" > output.log 2> error.log')
    await until(() => existsSync(path('ready')))
    step('inspect from second pane')
    await inspect('"%SWARMTERM_TASK_RUNNER%" -Status -Json > snapshot.json && echo done>inspected')
    await until(() => existsSync(path('inspected')))
    const view = JSON.parse(await readFile(path('snapshot.json'), 'utf8'))
    assert.equal(view.entries.length, 1)
    const [row] = view.entries
    assert.equal(row.state, 'running')
    assert.match(row.id, /^\d+-\d+$/)
    assert.match(view.queueId, /^[0-9a-f]{64}$/)
    step('verify Tasks dialog uses the same queue and ticket')
    await button.dispatchEvent('click')
    const item = dialog.locator('[data-task-id="' + row.id + '"]')
    await item.waitFor()
    assert.equal(await dialog.getAttribute('data-queue-id'), view.queueId)
    assert((await item.textContent()).includes('PID ' + row.pid))
    await dialog.getByRole('button', { name: 'Close Tasks' }).dispatchEvent('click')
    await writeFile(path('release'), 'ok')
    await submit('(echo %ERRORLEVEL%)>result.txt && echo done>completed')
    await until(() => existsSync(path('completed')))
    assert.equal((await readFile(path('result.txt'), 'utf8')).trim(), '7')
    for (const log of ['output.log', 'error.log']) {
      assert((await readFile(path(log), 'utf8')).includes(ticket))
    }
    const history = await readFile(join(dirname(cwd), 'queue/heavy-history.log'), 'utf8')
    assert.equal(history.split('finished id=' + row.id + ' exit=7').length, 2)
    await button.dispatchEvent('click')
    await dialog.getByText('The queue is empty').waitFor()
    step('verified exit 7, both streams, a single finish and an empty queue')
  } finally {
    await page.evaluate(async (ids) => {
      const { killTerminal } = await import('/src/tauri/terminal.ts')
      await Promise.all(ids.map((id) => killTerminal(id)))
    }, [first, second])
  }
}

await run(exe, hosted, step, exercise, { tasks: true })
