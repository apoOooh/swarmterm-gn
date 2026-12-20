import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const inactive = 'Inactive history'
const original = 'Offline native'
export const button = (page, name) => page.getByRole('button', { name, exact: true })
export const card = (mobile, name) => mobile.locator('.card').filter({
  has: mobile.getByRole('heading', { name, exact: true }),
})

async function rollout(home, cwd, id, label) {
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
  const file = join(dir, 'rollout-2026-01-01T10-00-00-' + id + '.jsonl')
  await writeFile(file,
    records.map((r) => JSON.stringify({ timestamp, ...r })).join('\n') + '\n')
  return () => appendFile(file, JSON.stringify({
    ...records[2],
    timestamp: '2026-01-01T10:01:00.000Z',
    payload: { ...records[2].payload, content: [{ type: 'output_text', text: 'Offline history updated' }] },
  }) + '\n')
}

export async function seedCatalog(home, cwd, id) {
  const other = join(home, 'other-workspace')
  await mkdir(other)
  const recentId = randomUUID()
  await rollout(home, other, randomUUID(), 'Other folder')
  await rollout(home, cwd, recentId, inactive)
  const appendTurn = await rollout(home, cwd, id, 'Offline history')
  const allow = (target) => writeFile(join(cwd, 'remote-fixture.txt'), target)
  await allow(id)
  return { appendTurn, recentId, allowResume: () => allow(recentId) }
}

// Never approve an unexpected action or target, even on the isolated origin.
export async function approve(mobile, control, title, target, action) {
  await control.click()
  const dialog = mobile.getByRole('dialog', { name: title, exact: true })
  await dialog.waitFor()
  assert.equal(await mobile.getByRole('dialog').count(), 1)
  assert.ok(await dialog.evaluate((el) => el.matches(':modal')))
  assert.equal(await dialog.locator('#confirm-target').textContent(), target)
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
  const row = mobile.locator('button.recent')
  await row.getByText(inactive + ' from user', { exact: true }).waitFor()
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
    inactive + ' from user · ' + original, 'Resume on PC')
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
