import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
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
  return { cwd, id, transcript: join(dir, id + '.jsonl'), agentId: 'claude-code', name: 'Offline Claude' }
}

export async function checkClaude(mobile, claude, step) {
  step('select Claude after the native idle detector recognizes its prompt')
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
  await checkSteering(mobile, claude.agentId, step)
  step('reconcile phone receipts with delayed Claude history after switching from live output')
  await button(mobile, 'Chat').click()
  const pending = thread.locator('.user').filter({ hasText: 'claude ping' })
  await pending.getByLabel('Sent to pane').waitFor()
  await appendFile(claude.transcript, JSON.stringify({
    type: 'user', sessionId: claude.id, cwd: claude.cwd,
    message: { role: 'user', content: 'claude ping' },
  }) + '\n')
  await pending.getByLabel('In conversation').waitFor()
  assert.equal(await pending.count(), 1)
}
