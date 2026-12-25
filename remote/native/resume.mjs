import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { approve, button } from './catalog.mjs'
import { checkQueuedSwitch } from './switch.mjs'

export async function checkPaneResume({ page, mobile, claude, step, until }) {
  step('search and preview an inactive Claude session from the current pane')
  const { cwd } = claude
  const id = randomUUID()
  const title = 'Resume offline review'
  const dir = join(dirname(cwd), '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/gu, '-'))
  const records = [
    { type: 'user', message: { role: 'user', content: title } },
    { type: 'assistant', message: { role: 'assistant', content: 'Archived response' } },
    { type: 'custom-title', customTitle: title },
  ]
  await writeFile(join(dir, id + '.jsonl'), records.map(record =>
    JSON.stringify({ ...record, timestamp: new Date().toISOString(), sessionId: id, cwd })).join('\n') + '\n',
    { flag: 'wx' })
  const before = await page.evaluate(async original => {
    const { useAppStore } = await import('/src/store/app-store.ts')
    const { getTerminalSpawnId } = await import('/src/lib/terminal-registry.ts')
    const { workspaces } = useAppStore.getState()
    const workspace = workspaces.find(w => w.layout.resumeSessionId === original)
    const { id, terminalId } = workspace.layout
    return { count: workspaces.length, workspace: workspace.id, id, terminalId, spawn: getTerminalSpawnId(terminalId) }
  }, claude.id)
  assert.ok(before.spawn)
  const field = mobile.getByLabel('Message claude-code', { exact: true })
  await field.fill('Keep this old draft separate')
  await button(mobile, 'Show session controls').click()
  await button(mobile, 'Resume session').click()
  await mobile.getByLabel('Search recent sessions').fill('offline review')
  await mobile.locator('button.recent').getByText(title, { exact: true }).click()
  await mobile.locator('.thread').getByText('Archived response', { exact: true }).waitFor()

  step('confirm Claude resume and verify a new process in the same pane')
  // Only the locally generated ID may launch a replacement fixture.
  await writeFile(join(cwd, 'remote-claude-fixture.txt'), id)
  const retry = process.argv.includes('--retry-draft')
  if (retry) await writeFile(join(cwd, 'retry-' + id + '.test'), '', { flag: 'wx' })
  await approve(mobile, button(mobile, 'Resume here'), 'Replace this session?',
    title + ' · ' + claude.name, 'Resume here')
  await until(() => page.evaluate(async ({ before, id }) => {
    const { useAppStore } = await import('/src/store/app-store.ts')
    const { getTerminalSpawnId, readScreenText } = await import('/src/lib/terminal-registry.ts')
    const { workspaces } = useAppStore.getState()
    const pane = workspaces.find(w => w.id === before.workspace)?.layout
    const spawn = getTerminalSpawnId(before.terminalId)
    return workspaces.length === before.count && pane?.id === before.id && pane.terminalId === before.terminalId &&
      pane.resumeSessionId === id && !!spawn && spawn !== before.spawn &&
      readScreenText(before.terminalId, true).includes('Native fixture ready')
  }, { before, id }))
  await mobile.getByText('Previous draft', { exact: true }).click()
  assert.equal(await mobile.getByLabel('Previous message').inputValue(), 'Keep this old draft separate')
  assert.equal(await field.inputValue(), '')
  // A later check revokes the phone and expects no pending local drafts.
  await button(mobile, 'Discard previous message').click()
  await button(mobile.getByRole('dialog', { name: 'Discard previous message?' }), 'Discard').click()
  await mobile.getByLabel('Previous message').waitFor({ state: 'detached' })
  assert.equal(await readFile(join(cwd, 'prompt-verdict-' + id + '.txt'), 'utf8'), 'no input')
  await checkQueuedSwitch({ page, mobile, claude, id, dir, step, until, retry })
}
