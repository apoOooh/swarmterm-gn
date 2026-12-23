// Same isolated debug build and supervisor as check-tasks-native.mjs.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { copyFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { run, until } from '../remote/native/environment.mjs'

const hosted = process.argv.includes('--host')
const step = text => console.log('[guidance]', text)

async function exercise({ page, cwd }) {
  await copyFile(new URL('./task-guidance-fixture.mjs', import.meta.url), join(cwd, 'capture.mjs'))
  await page.getByRole('button', { name: 'Tasks', exact: true }).waitFor({ timeout: 60000 })
  const named = await page.evaluate(async enabled => {
    const { setTerminalHostSettings } = await import('/src/tauri/terminal-host.ts')
    await setTerminalHostSettings({ enabled })
    const { saveAgentAccount } = await import('/src/tauri/accounts.ts')
    return (await saveAgentAccount({ agentId: 'codex', name: 'Test' })).id
  }, hosted)

  const toggle = (accountId, enabled) => page.evaluate(async ({ accountId, enabled }) => {
    const { setSwarmtermMcp } = await import('/src/tauri/swarmterm-mcp.ts')
    await setSwarmtermMcp('codex', accountId, enabled)
  }, { accountId, enabled })

  const ids = []
  async function pane(agentId, accountId) {
    const id = randomUUID()
    ids.push(id)
    const result = await page.evaluate(async ({ id, agentId, accountId, cwd }) => {
      const { createTerminal } = await import('/src/tauri/terminal.ts')
      return createTerminal(id, { agentId, accountId, cwd, cols: 120, rows: 24, shellId: 'cmd' }, () => {})
    }, { id, agentId, accountId, cwd })
    assert(result.ok && result.spawnId)
    return async (expected, launch = expected, captureOnly = false, jobs = false) => {
      const tag = randomUUID()
      const args = [tag, agentId ?? 'shell', expected ? 'yes' : 'no', launch ? 'yes' : 'no']
      if (jobs) args.push('jobs')
      const line = captureOnly
        ? 'if defined SWARMTERM_TASK_RUNNER if defined SWARMTERM_TASK_QUEUE_ID if defined SWARMTERM_TASK_HELP echo passed>' + tag + '.txt'
        : '"' + process.execPath + '" capture.mjs ' + args.join(' ')
      await page.evaluate(async ({ id, generation, line }) => {
        const { writeTerminalChecked } = await import('/src/tauri/terminal.ts')
        await writeTerminalChecked(id, generation, line + '\r')
      }, { id, generation: result.spawnId, line })
      const marker = join(cwd, tag + '.txt')
      if (jobs) {
        await until(() => existsSync(marker) || existsSync(join(cwd, tag + '.ready')), 30000)
        if (!existsSync(marker)) await decisions()
      }
      await until(() => existsSync(marker), 60000)
      assert.equal((await readFile(marker, 'utf8')).trim(), 'passed')
      step(args.slice(1).join(' ') + ' passed')
    }
  }

  let decisions
  try {
    await toggle(named, false)
    const codex = await pane('codex')
    const disabled = await pane('codex', named)
    await codex(true)
    step('exercise execution through real MCP and desktop approval')
    decisions = async () => {
      await page.bringToFront()
      await page.evaluate(async () => window.__TAURI_INTERNALS__.invoke('plugin:window|set_focus', { label: 'main' }))
      step('foreground desktop tasks')

      await page.getByRole('button', { name: 'Tasks', exact: true }).click()
      await page.getByRole('button', { name: /^Approvals/ }).click()
      for (const [command, action] of [['exit /b 9', 'Deny'], ['exit /b 7', 'Approve once']]) {
        step('waiting for review ' + action)
        step(JSON.stringify(await page.evaluate(async () => ({
          visible: !document.hidden, focused: document.hasFocus(),
          count: (await window.__TAURI_INTERNALS__.invoke('task_requests')).length,
          reviews: document.querySelectorAll('li button').length,
        }))))
        await page.getByRole('button', { name: 'Review', exact: true }).click()
        const modal = page.getByRole('dialog', { name: 'Review task request' })
        await modal.getByText(command, { exact: true }).waitFor()
        await modal.getByRole('button', { name: action }).click()
        await modal.waitFor({ state: 'hidden' })
      }
      await page.getByRole('button', { name: 'Close Tasks' }).click()
    }
    await codex(true, true, false, true)
    await disabled(false)
    await toggle(null, false)
    await codex(false, true)
    await (await pane('claude-code'))(true)
    await (await pane())(false)
    for (const agent of ['opencode', 'qwen', 'copilot', 'amp', 'gemini', 'cursor', 'antigravity', 'omp']) {
      await (await pane(agent))(true, true, true)
    }
  } finally {
    await page.evaluate(async ids => {
      const { killTerminal } = await import('/src/tauri/terminal.ts')
      await Promise.all(ids.map(id => killTerminal(id)))
    }, ids)
  }
}

await run(resolve(process.argv[2]), hosted, step, exercise, { tasks: true, interactive: true })
