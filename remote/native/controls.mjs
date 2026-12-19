import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { button, card, openActions, respond } from './catalog.mjs'

export async function checkSteering(mobile, agent, step) {
  const claude = agent === 'claude-code'
  const name = claude ? 'claude' : 'codex'
  const output = mobile.locator('.thread pre')
  const input = mobile.getByLabel('Message ' + agent, { exact: true })
  const send = button(mobile, 'Send')
  const interrupt = button(mobile, 'Interrupt agent')

  step('send idle ' + name + ' prompt and check live ConPTY acknowledgement')
  await button(mobile, 'Live output').click()
  await output.filter({ hasText: 'Native fixture ready' }).waitFor()
  assert.equal(await interrupt.count(), 0)
  await input.fill(claude ? 'claude ping' : 'offline ping')
  await send.click()
  await output.filter({ hasText: (claude ? 'Claude' : 'Native') + ' fixture acknowledged' }).waitFor()
  await mobile.waitForFunction(() => document.querySelector('.composer textarea')?.value === '')

  step('steer working ' + name + ' without interrupting or changing panes')
  await interrupt.waitFor()
  await input.fill(name + ' steer')
  assert(await interrupt.isEnabled() && await send.isEnabled())
  await send.click()
  const ack = output.filter({ hasText: name + ' steering acknowledged' })
  await ack.waitFor()
  await mobile.waitForFunction(() => document.querySelector('.composer textarea')?.value === '')
  await interrupt.waitFor({ state: 'hidden' })
  return ack
}

// Observe the real renderer through all four actions, including transient
// focus changes that polling after each phone response would miss.
async function observeDesktop(cwd) {
  const { useAppStore } = await import('/src/store/app-store.ts')
  const { collectLeaves } = await import('/src/lib/layout-tree.ts')
  const { getTerminalSpawnId, readScreenText } = await import('/src/lib/terminal-registry.ts')
  const before = useAppStore.getState()
  const existing = new Set(before.workspaces.map((w) => w.id))
  const identity = (state) => JSON.stringify([
    state.activeWorkspaceId,
    state.workspaces.filter((w) => existing.has(w.id)).map((w) => [
      w.id, w.focusedLeafId, collectLeaves(w.layout).map((p) => [
        p.id, p.terminalId, getTerminalSpawnId(p.terminalId),
      ]),
    ]),
  ])
  const baseline = identity(before)
  let intact = true
  const stop = useAppStore.subscribe((state) => { intact &&= identity(state) === baseline })
  return {
    stop,
    snapshot() {
      const state = useAppStore.getState()
      if (!intact || identity(state) !== baseline) throw Error('original panes or focus changed')
      return state.workspaces.filter((w) => !existing.has(w.id)).map((w) => ({
        id: w.id, name: w.name, sameFolder: w.cwd === cwd,
        panes: collectLeaves(w.layout).map((p) => {
          const output = readScreenText(p.terminalId, true)
          return {
            id: p.id, terminal: p.terminalId, spawn: getTerminalSpawnId(p.terminalId),
            agent: p.agentId, workspace: output.includes('Offline workspace ready'),
            split: output.includes('Offline split ready'),
          }
        }),
      }))
    },
  }
}

export async function checkControls({ page, mobile, cwd, original, step, until }) {
  const desktop = await page.evaluateHandle(observeDesktop, cwd)
  const snapshot = () => desktop.evaluate((observer) => observer.snapshot())
  async function create(source, action, marker) {
    await openActions(source)
    await button(source, action).click()
    await writeFile(join(cwd, 'remote-fresh-fixture.txt'), marker, { flag: 'wx' })
    await button(mobile, 'Codex').click()
    return until(async () => {
      const rows = await snapshot()
      if (!rows.length) return
      assert.equal(rows.length, 1)
      const row = rows[0]
      assert(row.sameFolder)
      if (row.panes.some((p) => p[marker] && p.spawn && p.agent === 'codex')) return row
    })
  }
  try {
    step('create background workspace from phone in the original folder')
    const fresh = await create(original, 'New workspace here', 'workspace')
    assert.equal(fresh.panes.length, 1)
    const workspace = card(mobile, fresh.name)
    // Seeing live output also proves the phone has the post-spawn generation
    // before it asks the desktop to split that pane.
    await workspace.locator('button.row').click()
    await button(mobile, 'Live output').click()
    await mobile.locator('pre').filter({ hasText: 'Offline workspace ready' }).waitFor()
    await button(mobile, 'Back to workspaces').click()

    step('start a second independent PTY from the phone')
    const split = await create(workspace, 'New session', 'split')
    assert.equal(split.id, fresh.id)
    assert.equal(split.panes.length, 2)
    const [first, second] = split.panes
    assert.deepEqual(first, fresh.panes[0])
    assert.notEqual(first.terminal, second.terminal)
    assert.notEqual(first.spawn, second.spawn)

    step('verify split output on phone and close only that pane')
    await workspace.locator('button.row').nth(1).click()
    await button(mobile, 'Live output').click()
    await mobile.locator('pre').filter({ hasText: 'Offline split ready' }).waitFor()
    await respond(mobile, button(mobile, 'Close pane'), 'Close this pane?')
    await until(async () => (await snapshot())[0]?.panes.length === 1)
    assert.deepEqual(await snapshot(), [fresh])
    await until(async () => await workspace.locator('button.row').count() === 1)

    step('close the new workspace without changing existing desktop panes')
    await openActions(workspace)
    await respond(mobile, button(workspace, 'Close'), 'Close all panes in ' + fresh.name + '?')
    await workspace.waitFor({ state: 'detached' })
    await original.waitFor()
    assert.deepEqual(await snapshot(), [])
  } finally {
    await desktop.evaluate((observer) => observer.stop())
    await desktop.dispose()
  }
}
