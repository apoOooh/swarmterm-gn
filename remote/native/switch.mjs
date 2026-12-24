import assert from 'node:assert/strict'
import { readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { approve, button } from './catalog.mjs'

export async function checkQueuedSwitch({ page, mobile, claude, id, dir, step, until, retry }) {
  step(retry ? 'switch Claude account with a scrolled draft during automatic retry' : 'queue a phone account switch behind a synthetic subagent start')
  const name = 'Offline switch profile'
  const before = await page.evaluate(async ({ id, name, retry }) => {
    const { useAgentAccountsStore } = await import('/src/store/agent-accounts-store.ts')
    const { useAppStore } = await import('/src/store/app-store.ts')
    const { useSubagentStore } = await import('/src/store/subagent-store.ts')
    const { getTerminalGeneration, getTerminalSpawnId } = await import('/src/lib/terminal-registry.ts')
    const profile = await useAgentAccountsStore.getState().save({ agentId: 'claude-code', name })
    const { layout } = useAppStore.getState().workspaces.find(w => w.layout.resumeSessionId === id)
    useAppStore.getState().renamePane(layout.id, 'Offline account check')
    const tid = layout.terminalId
    if (!retry) useSubagentStore.getState().note(tid, { generation: getTerminalGeneration(tid), edge: 'start' }, Date.now())
    return { profile, tid, leaf: layout.id, spawn: getTerminalSpawnId(tid) }
  }, { id, name, retry })
  assert.ok(before.profile.id && before.spawn)
  const title = 'Offline account check'
  await mobile.locator('.session-toggle').getByText(title, { exact: true }).first().waitFor({ state: 'attached' })
  const target = 'Default → ' + name
  const context = title + ' · ' + claude.name
  const picker = mobile.locator('.pane-account')
  await button(mobile, 'Show session controls').click()
  await picker.click()
  await approve(mobile, mobile.locator('.account-row').filter({ hasText: name }),
    'Switch account?', target, 'Switch account', context)
  step('verify the queued hold before overriding it')
  await picker.getByText(retry ? 'Queued · Draft on PC' : 'Queued · Subagents running', { exact: true }).waitFor()
  if (retry) {
    await mobile.getByRole('button', { name: 'Clear PC draft', exact: true }).waitFor()
    assert.equal(await mobile.getByText('A menu or question is open in this pane.', { exact: true }).count(), 0)
  }
  await picker.click()
  const force = mobile.locator('.account-pending').getByRole('button', { name: 'Switch now', exact: true })
  await force.waitFor()
  assert.ok(await page.evaluate(async ({ tid, profile, spawn, retry }) => {
    const { getTerminalSpawnId, getTerminalAccountId } = await import('/src/lib/terminal-registry.ts')
    const { byId, hold } = (await import('/src/store/pending-switch-store.ts')).usePendingSwitchStore.getState()
    return byId[tid]?.to === profile.id && hold[tid] === (retry ? 'draft' : 'subagents') &&
      getTerminalSpawnId(tid) === spawn && !getTerminalAccountId(tid)
  }, { ...before, retry }))

  step('confirm Switch now and verify the restarted profile and copied transcript')
  // Preserve the first process verdict. The fixture exclusively creates a new file on restart.
  const verdict = join(claude.cwd, 'prompt-verdict-' + id + '.txt')
  await rename(verdict, verdict + '.before-switch')
  await approve(mobile, force, 'Switch account now?', target, 'Switch now', context)
  await until(() => page.evaluate(async ({ tid, profile, spawn, leaf, id }) => {
    const { useAppStore } = await import('/src/store/app-store.ts')
    const { getTerminalAccountId, getTerminalSpawnId, readScreenText } = await import('/src/lib/terminal-registry.ts')
    const { byId } = (await import('/src/store/pending-switch-store.ts')).usePendingSwitchStore.getState()
    const pane = useAppStore.getState().workspaces.find(w => w.layout.id === leaf)?.layout
    const next = getTerminalSpawnId(tid)
    return pane?.terminalId === tid && pane.resumeSessionId === id && !byId[tid] &&
      getTerminalAccountId(tid) === profile.id && !!next && next !== spawn &&
      readScreenText(tid, true).includes('Native fixture ready')
  }, { ...before, id }))
  step('verify active profile on phone and copied transcript in isolated profile')
  // The phone can receive the replacement generation after the desktop is
  // already ready. A replacement closes the old sheet, including during polling.
  await until(async () => {
    const collapsed = mobile.locator('.session-toggle[aria-expanded=false]')
    if (await collapsed.isVisible()) await collapsed.click()
    return picker.getByText(name, { exact: true }).isVisible()
  })
  await button(mobile, 'Hide session controls').click()
  const to = join(before.profile.configDir, 'projects', claude.cwd.replace(/[^a-zA-Z0-9]/gu, '-'))
  assert.notEqual(to, dir)
  assert.deepEqual(await readFile(join(to, id + '.jsonl')), await readFile(join(dir, id + '.jsonl')))
  assert.equal(await readFile(verdict, 'utf8'), 'no input')
}
