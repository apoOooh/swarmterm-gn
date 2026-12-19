import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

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
  const button = (name) => mobile.getByRole('button', { name, exact: true })
  step('select Claude after the native idle detector recognizes its prompt')
  await button('‹ Sessions').click()
  const workspace = mobile.locator('.card').filter({
    has: mobile.getByRole('heading', { name: claude.name, exact: true }),
  })
  await workspace.locator('button.row:has([data-state="idle"])').filter({ hasText: claude.agentId }).click()
  step('verify Claude Unicode history and author roles')
  const thread = mobile.locator('.thread')
  await thread.locator('.user').getByText(prompt, { exact: true }).waitFor()
  await thread.locator('.assistant').getByText(reply, { exact: true }).waitFor()
  assert.equal(await thread.getByText('Offline history updated').count(), 0)
  step('send one bracketed Claude prompt and read its live acknowledgement')
  await button('Live output').click()
  await thread.locator('pre').filter({ hasText: 'Native fixture ready' }).waitFor()
  await mobile.getByLabel('Message claude-code', { exact: true }).fill('claude ping')
  await button('Send').click()
  await thread.locator('pre').filter({ hasText: 'Claude fixture acknowledged' }).waitFor()
  await mobile.waitForFunction(() => document.querySelector('textarea')?.value === '')
}
