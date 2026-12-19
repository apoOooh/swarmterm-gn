import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { button, card } from './catalog.mjs'
import { checkSteering } from './controls.mjs'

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
  const records = [
    { type: 'user', message: { role: 'user', content: prompt } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } },
  ]
  const lines = records.map((record) => JSON.stringify({ ...record, sessionId: id, cwd }))
  await writeFile(join(dir, id + '.jsonl'), lines.join('\n') + '\n', { flag: 'wx' })
  return { cwd, id, agentId: 'claude-code', name: 'Offline Claude' }
}

export async function checkClaude(mobile, claude, step) {
  step('select Claude after the native idle detector recognizes its prompt')
  await button(mobile, 'Back to workspaces').click()
  const workspace = card(mobile, claude.name)
  await workspace.locator('button.row:has([data-state="idle"])').filter({ hasText: 'Claude Code' }).click()
  step('verify Claude Unicode history and author roles')
  const thread = mobile.locator('.thread')
  await thread.locator('.user').getByText(prompt, { exact: true }).waitFor()
  await thread.locator('.assistant').getByText(reply, { exact: true }).waitFor()
  assert.equal(await thread.getByText('Offline history updated').count(), 0)
  await checkSteering(mobile, claude.agentId, step)
}
