import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { approve, button, card, openActions } from './catalog.mjs'

async function checkCommands(mobile, claude, input, send, output, step) {
  // The Android fixture uses different conversation names. Pin this
  // selection before opening the picker and verify every confirmation.
  const header = mobile.locator('.session-toggle')
  const pane = await header.locator('b').textContent()
  const target = pane + ' · ' + await header.locator('.session-workspace').textContent()
  // Live output can arrive before the next pane snapshot refreshes
  // the slash token. Allow a poll before starting the next command.
  const settle = () => new Promise(resolve => setTimeout(resolve, 1500))
  const option = (text) => mobile.getByRole('button').filter({ has: mobile.getByText(text, { exact: true }) })
  const provider = claude ? '/cost' : '/persistent'

  async function submit(command, title, action) {
    assert.equal((await input.inputValue()).trimEnd(), command)
    if (title) await approve(mobile, send, title, target, action)
    else await send.click()
    await output.filter({ hasText: 'Received ' + command }).waitFor()
    await mobile.waitForFunction(() => document.querySelector('.composer textarea')?.value === '')
    await settle()
  }

  step('select a goal command for the idle pane')
  await input.fill('/')
  await option(provider).waitFor()
  assert.equal(await option(claude ? '/persistent' : '/cost').count(), 0)
  await option('/goal').click()
  if (claude) await submit('/goal')
  else await submit('/goal', 'Send /goal?', 'Send /goal')

  step('submit a goal with explicit text and verify the provider command')
  await input.fill('/goal offline objective')
  await submit('/goal offline objective')
  await button(mobile, 'Slash commands').click()
  if (!claude) await input.fill('/persistence')
  await option(provider).click()
  if (claude) await submit(provider)
  else await submit(provider, 'Change persistent mode?', 'Change mode')

  step('cancel and confirm clearing the goal on the original pane')
  await input.fill('/')
  await option('/goal clear').click()
  await approve(mobile, send, 'Clear goal?', target, 'Cancel')
  await submit('/goal clear', 'Clear goal?', 'Clear goal')
  if (claude) {
    step('send /model through Claude suggestions and select Opus in the live menu')
    await output.filter({ hasText: 'auto mode on' }).waitFor()
    await input.pressSequentially('/model', { delay: 150 })
    await send.click()
    const menu = mobile.locator('.menu-keys')
    for (const [highlight, key] of [
      ['❯ 1. Default', 'Down'], ['❯ 2. Opus', 'Up'],
      ['❯ 1. Default', 'Down'], ['❯ 2. Opus', 'Enter'],
    ]) {
      step('wait for Claude model ' + highlight + ' and press ' + key)
      await output.filter({ hasText: highlight }).waitFor()
      await button(menu, key).click()
    }
    await output.filter({ hasText: 'Selected model Opus' }).waitFor()
    await menu.waitFor({ state: 'hidden' })
  } else {
    const menu = mobile.locator('.menu-keys')
    for (const [typed, model, effort] of [[true, 'GPT-6.2-Sol', 'high'], [false, 'GPT-6.3-Astra', 'low']]) {
      step('change ongoing Codex model and effort via ' + (typed ? '/model' : 'model picker'))
      if (typed) {
        await input.fill('/model')
        await send.click()
      } else {
        await button(mobile, 'Show session controls').click()
        await mobile.locator('.model-button').click()
        await button(mobile, 'Choose model and effort in the CLI').click()
      }
      for (const [title, next] of [['Select Model and Effort', model], ['Select Reasoning Level', effort]]) {
        await output.filter({ hasText: title }).waitFor()
        await settle()
        await button(menu, 'Down').click()
        await output.filter({ hasText: '› 2. ' + next }).waitFor()
        await settle()
        await button(menu, 'Enter').click()
      }
      await output.filter({ hasText: model + ' ' + effort + ' · weekly' }).waitFor()
      await menu.waitFor({ state: 'hidden' })
      await settle()
    }
  }
}

export async function checkSteering(mobile, agent, step, cwd) {
  const claude = agent === 'claude-code'
  const name = claude ? 'claude' : 'codex'
  const output = mobile.locator('.thread pre')
  const input = mobile.getByLabel('Message ' + agent, { exact: true })
  const send = button(mobile, 'Send')
  const interrupt = button(mobile, 'Interrupt agent')

  step('check ' + name + ' readiness before slash commands')
  await button(mobile, 'Show session controls').click()
  await button(mobile, 'Live output').click()
  await output.filter({ hasText: 'Native fixture ready' }).waitFor()
  assert.equal(await interrupt.count(), 0)
  step('send manual Down and confirmed Enter in ' + name + ' without a detected question')
  await button(mobile, 'More session actions').click()
  await button(mobile, 'Answer').click()
  const answer = mobile.getByRole('dialog', { name: 'Answer prompt', exact: true })
  const preview = answer.getByLabel('Screen of this pane')
  await preview.filter({ hasText: 'Native fixture ready' }).waitFor()
  await button(answer, 'Down').click()
  await preview.filter({ hasText: 'Manual selection moved' }).waitFor()
  await button(answer, 'Enter').click()
  await button(answer, 'Send Enter').click()
  await preview.filter({ hasText: 'Manual choice accepted' }).waitFor()
  await button(answer, 'Close answer controls').click()
  await output.filter({ hasText: 'Manual choice accepted' }).waitFor()
  if (claude) {
    step('answer the detected Claude decision above a filled composer')
    await output.filter({ hasText: '❯ 1. Yes' }).waitFor()
    await button(mobile, 'Down').click()
    await output.filter({ hasText: '❯ 2. Not now' }).waitFor()
    await button(mobile, 'Enter').click()
    const dialog = mobile.getByRole('dialog', { name: 'Send Enter?' })
    await dialog.getByText('❯ 2. Not now', { exact: false }).first().waitFor()
    await button(dialog, 'Send Enter').click()
    await output.filter({ hasText: 'unsent draft' }).waitFor({ state: 'hidden' })
    step('paste a synthetic Claude login code and confirm Enter separately')
    await output.filter({ hasText: 'Paste code here if prompted' }).waitFor()
    await button(mobile, 'More session actions').click()
    await button(mobile, 'Answer').click()
    await answer.getByLabel('Claude login code', { exact: true }).fill('offline-only#fixture')
    await button(answer, 'Send code').click()
    await preview.filter({ hasText: 'Code received' }).waitFor()
    await button(answer, 'Enter').click()
    await button(answer, 'Send Enter').click()
    await preview.filter({ hasText: 'Manual choice accepted' }).waitFor()
    await button(answer, 'Close answer controls').click()
    await input.waitFor()
  }
  await checkCommands(mobile, claude, input, send, output, step)

  if (claude) await output.filter({ hasText: 'Usage limit reached' }).waitFor()
  step('send idle ' + name + ' prompt and check live ConPTY acknowledgement')
  if (claude) await input.pressSequentially('claude ping', { delay: 120 })
  else await input.fill('offline ping')
  await send.click()
  await output.filter({ hasText: (claude ? 'Claude' : 'Native') + ' fixture acknowledged' }).waitFor()
  await mobile.waitForFunction(() => document.querySelector('.composer textarea')?.value === '')

  if (claude) {
    step('choose low effort while Claude works under a clipped conversation title')
    await interrupt.waitFor()
    await output.filter({ hasText: 'How many more open box or stuff to do is… ─' }).waitFor()
    await button(mobile, 'Show session controls').click()
    await button(mobile, 'Model Opus 5.6, effort high. Change').click()
    const picker = mobile.getByRole('dialog', { name: 'Model and effort' })
    await button(picker, 'low').click()
    await output.filter({ hasText: 'Effort set to low' }).waitFor()
    await button(mobile, 'Show session controls').click()
    await button(mobile, 'Model Opus 5.6, effort low. Change').waitFor()
    await button(mobile, 'Hide session controls').click()
    step('submit /effort through Claude suggestions in the same working pane')
    await input.fill('/effort')
    await send.click()
    await output.filter({ hasText: 'Received /effort' }).waitFor()
    await mobile.waitForFunction(() => document.querySelector('.composer textarea')?.value === '')
    assert.ok(await interrupt.isVisible())
  }

  step('steer working ' + name + ' without interrupting or changing panes')
  await interrupt.waitFor()
  await interrupt.click()
  const confirmation = mobile.getByRole('dialog', { name: 'Interrupt agent?', exact: true })
  const cancel = button(confirmation, 'Cancel')
  assert(await cancel.evaluate(el => document.activeElement === el))
  await cancel.click()
  await confirmation.waitFor({ state: 'detached' })
  await input.fill(claude
    ? 'A long draft that wraps while two background agents finish working. Check every item before proceeding and keep the previous results. Continue playing.'
    : name + ' steer')
  assert(await interrupt.isEnabled() && await send.isEnabled())
  await send.click()
  if (!claude) {
    await mobile.waitForFunction(() => document.querySelector('.composer textarea')?.value === '')
    await writeFile(join(cwd, 'ask-question.test'), '', { flag: 'wx' })
    step('answer a single Codex free-text question during Needs input')
    await mobile.getByText('Send a text answer', { exact: true }).waitFor()
    await mobile.waitForFunction(() => document.querySelector('.composer textarea')?.value === '')
    await input.fill('offline answer')
    await send.click()
  }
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
            account: p.accountId, agent: p.agentId,
            workspace: output.includes('Offline workspace ready'),
            split: output.includes('Offline split ready'),
          }
        }),
      }))
    },
  }
}

export async function seedProfile(page) {
  const profile = await page.evaluate(async () => {
    const { useAgentAccountsStore } = await import('/src/store/agent-accounts-store.ts')
    const { id } = await useAgentAccountsStore.getState().save({ agentId: 'codex', name: 'Offline profile' })
    return id
  })
  assert(profile)
  return profile
}

export async function checkControls({ page, mobile, cwd, original, profile, step, until }) {
  const desktop = await page.evaluateHandle(observeDesktop, cwd)
  const snapshot = () => desktop.evaluate((observer) => observer.snapshot())
  const dialog = mobile.locator('dialog[open]:not(.session-sheet)')
  async function create(marker, account, submit) {
    await button(dialog, 'Codex').click()
    const choice = dialog.getByRole('group', { name: 'Account' }).getByRole('button')
      .filter({ hasText: account })
    await choice.click()
    assert.equal(await choice.getAttribute('aria-pressed'), 'true')
    await writeFile(join(cwd, 'remote-fresh-fixture.txt'), marker, { flag: 'wx' })
    await button(dialog, submit).click()
    await dialog.waitFor({ state: 'hidden' })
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
    await button(mobile, 'New workspace').click()
    await dialog.getByLabel('Source workspace').selectOption({ label: 'Offline native' })
    await dialog.getByLabel('Workspace name').fill('Offline created')
    const fresh = await create('workspace', 'Default', 'Create workspace')
    assert.equal(fresh.name, 'Offline created')
    assert.equal(fresh.panes[0].account, undefined)
    assert.equal(fresh.panes.length, 1)
    const workspace = card(mobile, fresh.name)
    // Seeing live output also proves the phone has the post-spawn generation
    // before it asks the desktop to split that pane.
    await button(mobile, 'Show session controls').click()
    await button(mobile, 'Live output').click()
    await mobile.locator('pre').filter({ hasText: 'Offline workspace ready' }).waitFor()
    await button(mobile, 'Show session controls').click()
    await button(mobile, 'Back to workspaces').click()

    step('start a second independent PTY from the phone')
    await workspace.getByRole('button', { name: /^New session in / }).click()
    assert.equal(await dialog.getByLabel('Workspace', { exact: true }).inputValue(), fresh.id)
    assert.equal(await button(dialog, 'Workspace setting').getAttribute('aria-pressed'), 'true')
    const split = await create('split', 'Offline profile', 'Start session')
    assert.equal(split.id, fresh.id)
    assert.equal(split.panes.length, 2)
    const [first, second] = split.panes
    assert.deepEqual(first, fresh.panes[0])
    assert.equal(second.account, profile)
    assert.notEqual(first.terminal, second.terminal)
    assert.notEqual(first.spawn, second.spawn)

    step('verify split output on phone and close only that pane')
    await button(mobile, 'Show session controls').click()
    await button(mobile, 'Live output').click()
    await mobile.locator('pre').filter({ hasText: 'Offline split ready' }).waitFor()
    step('check selected pane profile and unavailable usage windows')
    await button(mobile, 'Show session controls').click()
    await mobile.locator('.pane-account').filter({ hasText: 'Offline profile' }).click()
    const current = dialog.locator('.account-row[aria-current="true"]')
    await current.getByText('Offline profile', { exact: true }).waitFor()
    assert.equal(await current.getByText('Unavailable', { exact: true }).count(), 2)
    await button(dialog, 'Close accounts').click()
    await approve(mobile, button(mobile, 'Close pane'), 'Close pane?', 'codex · 2 · ' + fresh.name, 'Close pane')
    await until(async () => (await snapshot())[0]?.panes.length === 1)
    assert.deepEqual(await snapshot(), [fresh])
    await until(async () => await workspace.locator('button.row').count() === 1)

    step('close the new workspace without changing existing desktop panes')
    await openActions(workspace)
    await approve(mobile, button(workspace, 'Close workspace'), 'Close workspace?', fresh.name, 'Close workspace')
    await workspace.waitFor({ state: 'detached' })
    await original.waitFor()
    assert.deepEqual(await snapshot(), [])
  } finally {
    await desktop.evaluate((observer) => observer.stop())
    await desktop.dispose()
  }
}
