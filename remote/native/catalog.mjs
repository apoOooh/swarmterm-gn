import { seedCodexAgents } from './agents.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const inactive = 'Inactive history'
const recentTitle = 'Review archived notes'
export const activeTitle = 'Plan offline release'
const oldest = 'First offline request'
const original = 'Offline native'
export const button = (page, name) => page.getByRole('button', { name, exact: true })
export const card = (mobile, name) => mobile.locator('.card').filter({
  has: mobile.getByRole('heading', { name, exact: true }),
})

// Stay below the per-record budget. A single sparse scan cannot reach
// the first prompt, even though the entire visible history is tiny.
function backfill(prompt) {
  const hidden = { type: 'response_item', payload: { type: 'message', role: 'developer',
    content: [{ type: 'input_text', text: 'private-marker' + '.'.repeat(512 * 1024) }] } }
  return [
    { ...prompt, payload: { ...prompt.payload, content: [{ type: 'input_text', text: oldest }] } },
    ...Array(17).fill(hidden),
    { type: 'event_msg', payload: { type: 'collab_agent_spawn_end',
      new_agent_nickname: 'Atlas', status: 'running', prompt: 'private-marker' } },
  ]
}

async function rollout(home, cwd, id, label, active = false) {
  const dir = join(home, '.codex/sessions/2026/01/01')
  await mkdir(dir, { recursive: true })
  const timestamp = '2026-01-01T10:00:00.000Z'
  const records = [
    { type: 'session_meta', payload: { id, cwd, source: 'cli' } },
    ...['user', 'assistant'].map((role) => ({
      type: 'response_item',
      payload: {
        role, type: 'message',
        content: [{
          type: role === 'user' ? 'input_text' : 'output_text',
          text: label + ' from ' + role,
        }],
      },
    })),
  ]
  if (active) records.splice(1, 0, ...backfill(records[1]))
  const file = join(dir, 'rollout-2026-01-01T10-00-00-' + id + '.jsonl')
  await writeFile(file,
    records.map((r) => JSON.stringify({ timestamp, ...r })).join('\n') + '\n')
  if (active) await seedCodexAgents(dir, cwd, id)
  const reply = records.at(-1)
  return (image = false) => appendFile(file, JSON.stringify({
    ...reply,
    timestamp: image ? '2026-01-01T10:02:00.000Z' : '2026-01-01T10:01:00.000Z',
    payload: { ...reply.payload, content: [
      { type: 'output_text', text: image ? join(cwd, 'offline-screen.png') : '[Offline clip](offline-clip.webm)\n\nOffline history updated' },
    ] },
  }) + '\n')
}

export async function seedCatalog(home, cwd, id) {
  const other = join(home, 'other-workspace')
  await mkdir(other)
  const recentId = randomUUID()
  await rollout(home, other, randomUUID(), 'Other folder')
  await rollout(home, cwd, recentId, inactive)
  const appendTurn = await rollout(home, cwd, id, 'Offline history', true)
  const index = [[id, activeTitle], [recentId, recentTitle]].map(([id, thread_name]) =>
    JSON.stringify({ id, thread_name, updated_at: '2026-01-01T10:00:00.000Z' }))
  await writeFile(join(home, '.codex/session_index.jsonl'), index.join('\n') + '\n', { flag: 'wx' })
  const allow = (target) => writeFile(join(cwd, 'remote-fixture.txt'), target)
  await allow(id)
  return { appendTurn, recentId, allowResume: () => allow(recentId) }
}

export async function checkHistory(mobile, step) {
  step('read real rollout and cross the first scan boundary')
  const thread = mobile.locator('.thread')
  await thread.locator('.user').getByText('Offline history from user', { exact: true }).waitFor()
  await thread.locator('.assistant').getByText('Offline history from assistant', { exact: true }).waitFor()
  await thread.locator('.subagent-event[data-state="started"]').getByText('Atlas', { exact: true }).waitFor()
  const first = thread.getByText(oldest, { exact: true })
  assert.equal(await first.count(), 0)
  await button(thread, 'Earlier messages').click()
  await first.waitFor()
  assert(!(await thread.textContent()).includes('private-marker'))
}

// Never approve an unexpected action or target, even on the isolated origin.
export async function approve(mobile, control, title, target, action, secondary = '') {
  await control.click()
  const dialog = mobile.getByRole('dialog', { name: title, exact: true })
  await dialog.waitFor()
  assert.equal(await mobile.locator('dialog[open]:not(.session-sheet)').count(), 1)
  assert.ok(await dialog.evaluate((el) => el.matches(':modal')))
  const summary = dialog.locator('#confirm-target')
  assert.equal(await summary.textContent(), target + secondary)
  assert.deepEqual(await summary.locator('small').allTextContents(), secondary ? [secondary] : [])
  assert.ok(await button(dialog, 'Cancel').evaluate((el) => document.activeElement === el))
  await button(dialog, action).click()
  await dialog.waitFor({ state: 'detached' })
}

export async function openActions(workspace) {
  const actions = workspace.locator('details')
  if (!(await actions.evaluate((node) => node.open))) await actions.locator('summary').click()
}

async function rename(page, mobile, from, to) {
  const workspace = card(mobile, from)
  await openActions(workspace)
  await Promise.all([
    mobile.waitForEvent('dialog').then(async (dialog) => {
      if (dialog.type() !== 'prompt' || dialog.message() !== 'Workspace name' || dialog.defaultValue() !== from) {
        await dialog.dismiss()
        throw Error('unexpected mobile dialog')
      }
      await dialog.accept(to)
    }),
    button(workspace, 'Rename').click(),
  ])
  await page.getByText(to, { exact: true }).filter({ visible: true }).first().waitFor()
  await card(mobile, to).waitFor()
}

export async function checkCatalog({ page, mobile, catalog, step, until }) {
  step('rename workspace from phone, verify desktop label and restore original name')
  await rename(page, mobile, original, 'Renamed offline')
  await rename(page, mobile, 'Renamed offline', original)

  step('list only inactive chats in the selected workspace')
  await button(mobile, 'Recent sessions for ' + original).click()
  step('wait for the inactive synthetic rollout')
  const row = mobile.locator('button.recent')
  await row.getByText(recentTitle, { exact: true }).waitFor()
  assert.equal(await row.count(), 1)
  step('preview inactive history without a live input')
  await row.click()
  await mobile.locator('.thread').getByText(inactive + ' from assistant', { exact: true }).waitFor()
  assert.equal(await mobile.locator('textarea').count(), 0)
  assert.equal(await page.evaluate(async (id) => {
    const { useAppStore } = await import('/src/store/app-store.ts')
    return useAppStore.getState().workspaces.some((w) => w.layout.resumeSessionId === id)
  }, catalog.recentId), false)

  step('resume verified inactive session in a second offline PTY')
  // The original shell already launched its agent. Replace its one allowed
  // ID with the second locally generated fixture ID, never a browser value.
  await catalog.allowResume()
  await approve(mobile, button(mobile, 'Resume on PC'), 'Resume session?',
    recentTitle + ' · ' + original, 'Resume on PC')
  await card(mobile, original).waitFor()
  await until(() => page.evaluate(async (id) => {
    const { useAppStore } = await import('/src/store/app-store.ts')
    const { readScreenText } = await import('/src/lib/terminal-registry.ts')
    const { workspaces, activeWorkspaceId } = useAppStore.getState()
    const matches = workspaces.filter((w) => w.layout.resumeSessionId === id)
    return matches.length === 1 && matches[0].id !== activeWorkspaceId &&
      readScreenText(matches[0].layout.terminalId, true).includes('Native fixture ready')
  }, catalog.recentId))
  return card(mobile, original)
}
