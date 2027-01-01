import { checkInlineImage } from './media.mjs'
import { seedClaudeAgents, checkAgents } from './agents.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { until } from './environment.mjs'
import { button, card } from './catalog.mjs'
import { checkSteering } from './controls.mjs'

const title = 'Check translations'
const prompt = 'Prüfe die Änderung – 東京'
const reply = 'Gotowe, żadnych błędów ✓'

export async function seedClaude(home) {
  const cwd = join(home, 'claude-workspace')
  const id = randomUUID()
  await mkdir(cwd)
  await writeFile(join(cwd, 'remote-claude-fixture.txt'), id, { flag: 'wx' })
  // Match sessions::claude::encode_project_dir, including non-ASCII paths.
  const dir = join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/gu, '-'))
  await mkdir(dir, { recursive: true })
  const calls = Array.from({ length: 10 }, (_, i) => ({
    type: 'tool_use', name: 'Read', id: 'toolu_private_' + i, input: { file_path: 'sample.txt', extra: 'private-marker' },
  }))
  const results = calls.map(({ id }) => ({
    type: 'tool_result', tool_use_id: id, content: 'private-marker',
  }))
  const records = [
    { type: 'user', message: { role: 'user', content: '\n<pasted_content id="abcd">\n' + prompt + '\n</pasted_content id="abcd">\n' } },
    { type: 'assistant', message: { role: 'assistant', content: calls } },
    { type: 'user', message: { role: 'user', content: results } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } },
    { type: 'custom-title', customTitle: title },
  ]
  const lines = records.map((record) => JSON.stringify({ ...record, sessionId: id, cwd }))
  await writeFile(join(dir, id + '.jsonl'), lines.join('\n') + '\n', { flag: 'wx' })
  await seedClaudeAgents(dir, cwd, id)
  return { cwd, id, transcript: join(dir, id + '.jsonl'), agentId: 'claude-code', name: 'Offline Claude' }
}

// The native store and the pane, not what the phone believes.
const desktopPools = (page, name) => page.evaluate(async (name) => {
  const { listAccountPools } = await import('/src/tauri/accounts.ts')
  const { useAppStore } = await import('/src/store/app-store.ts')
  const { getTerminalSpawnId } = await import('/src/lib/terminal-registry.ts')
  const { layout } = useAppStore.getState().workspaces.find((w) => w.name === name)
  const { pools } = await listAccountPools()
  return {
    pools: pools.map(({ id, name, members, threshold, weeklyThreshold, whenExhausted }) =>
      ({ id, name, members, threshold, weeklyThreshold, whenExhausted })),
    joined: layout.poolId ?? null, spawn: getTerminalSpawnId(layout.terminalId),
  }
}, name)

async function checkPools(page, mobile, claude, step) {
  const read = () => desktopPools(page, claude.name)
  const before = await read()
  assert.deepEqual([before.pools, before.joined], [[], null])
  const bar = mobile.locator('.pane-account')
  const dialog = mobile.locator('dialog[open]:not(.session-sheet)')
  const closed = () => dialog.waitFor({ state: 'detached' })
  const pool = { name: 'Offline pool', members: [null], threshold: 85, weeklyThreshold: 95, whenExhausted: 'resume' }

  step('create an account pool from the phone in the native store')
  await button(mobile, 'Show session controls').click()
  await bar.click()
  await button(dialog, 'New pool').click()
  await dialog.getByLabel('Name').fill(pool.name)
  await dialog.getByLabel('Add account').selectOption({ index: 1 })
  await dialog.getByRole('checkbox').check()
  await button(dialog, 'Save pool').click()
  await closed()
  const { pools: [{ id, ...created }] } = await read()
  assert.deepEqual(created, pool)

  step('join the pool from the phone without restarting the pane')
  await bar.click()
  await dialog.getByText(pool.name, { exact: true }).click()
  await button(mobile, 'Use pool').click()
  await until(async () => (await read()).joined === id)
  // Phone headers hide the pool prefix. Verify the visible account and
  // active pool in the picker before editing, plus the native PTY identity.
  assert.equal((await read()).spawn, before.spawn)
  await closed()

  step('edit the pool of an open pane')
  await bar.click()
  await dialog.getByRole('heading', { name: 'Using Default in ' + pool.name, exact: true }).waitFor()
  await dialog.locator('.account-row[aria-current="true"]').getByText(pool.name, { exact: true }).waitFor()
  await button(dialog, 'Edit ' + pool.name).click()
  await dialog.getByLabel('5-hour threshold').fill('75')
  await dialog.getByLabel('Weekly threshold').fill('87')
  await button(dialog, 'Save pool').click()
  await closed()
  assert.deepEqual((await read()).pools, [{ id, ...pool, threshold: 75, weeklyThreshold: 87 }])

  step('leave the pool')
  await bar.click()
  await button(dialog, 'Leave pool').click()
  await mobile.getByText('Leave account pool?').waitFor()
  await button(mobile, 'Leave pool').click()
  await until(async () => (await read()).joined === null)
  await closed()

  step('delete the pool')
  await bar.click()
  await button(dialog, 'Edit ' + pool.name).click()
  await button(dialog, 'Delete').click()
  await button(dialog, 'Delete pool').click()
  await closed()
  await button(mobile, 'Hide session controls').click()
  assert.deepEqual(await read(), before)
}

export async function checkClaude(page, mobile, claude, step) {
  step('select Claude after the native idle detector recognizes its prompt')
  await button(mobile, 'Show session controls').click()
  await button(mobile, 'Back to workspaces').click()
  const workspace = card(mobile, claude.name)
  await workspace.locator('button.row:has([data-state="idle"])').getByText(title, { exact: true }).click()
  step('verify Claude Unicode history and author roles')
  const thread = mobile.locator('.thread')
  await thread.locator('.user').getByText(prompt, { exact: true }).waitFor()
  assert.equal(await thread.locator('.user').getByText(prompt, { exact: true }).count(), 1)
  await thread.locator('.assistant').getByText(reply, { exact: true }).waitFor()
  assert.equal(await thread.getByText('Offline history updated').count(), 0)
  step('expand grouped Claude calls and receipts without private arguments or results')
  const tools = thread.locator('.tool-group')
  await tools.locator('summary').getByText('10 tool calls', { exact: true }).click()
  await tools.getByText('10 results returned', { exact: true }).waitFor()
  assert.equal(await tools.locator('li[data-action="call"]').getByText('Read', { exact: true }).count(), 10)
  assert.equal(await tools.locator('.tool-summary').filter({ hasText: 'sample.txt' }).count(), 10)
  assert(!/private-marker|toolu_private/.test(await thread.textContent()))
  await checkAgents(mobile, step, 'claude-code')
  await checkPools(page, mobile, claude, step)
  await checkSteering(mobile, claude.agentId, step)
  step('reconcile phone receipts with delayed Claude history after switching from live output')
  await button(mobile, 'Show session controls').click()
  await button(mobile, 'Chat').click()
  const pending = thread.locator('.user').filter({ hasText: 'claude ping' })
  await pending.getByLabel('Sent to pane').waitFor()
  await appendFile(claude.transcript, JSON.stringify({
    type: 'user', sessionId: claude.id, cwd: claude.cwd,
    message: { role: 'user', content: 'claude ping' },
  }) + '\n')
  await pending.getByLabel('In conversation').waitFor()
  assert.equal(await pending.count(), 1)
  const old = new Date('2020-01-01T00:00:00Z')
  await utimes(join(claude.cwd, 'offline-screen.png'), old, old)
  await appendFile(claude.transcript, JSON.stringify({
    type: 'assistant', sessionId: claude.id, cwd: claude.cwd, timestamp: old.toISOString(),
    message: { role: 'assistant', content: [{ type: 'text', text: join(claude.cwd, 'offline-screen.png') }] },
  }) + '\n')
  await checkInlineImage(mobile, step, 'Claude')
}
