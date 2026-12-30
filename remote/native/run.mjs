// See README.md. Log only known stage names; Playwright errors can include
// private enrollment links, QR values or verification codes.
import { checkAgents } from './agents.mjs'
import assert from 'node:assert/strict'
import { copyFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { run, until } from './environment.mjs'
import { activeTitle, button, card, checkCatalog, checkHistory } from './catalog.mjs'
import { checkControls, checkSteering, seedProfile } from './controls.mjs'
import { checkInlineImage, checkMedia, seedMedia } from './media.mjs'
import { checkFiles, seedFiles } from './files.mjs'
import { checkPaneResume } from './resume.mjs'
import { checkClaude } from './claude.mjs'
import { localRelay } from './relay.mjs'
import { checkTaskMonitor } from './task-monitor.mjs'
import { copiedFragment, readQr } from './enrollment.mjs'

const hosted = process.argv.includes('--host')
const taskMonitor = process.argv.includes('--task-monitor')
let stage
function step(name) {
  stage = name
  console.log('native remote | ' + name)
}
const text = (page, value) => page.getByText(value, { exact: true })
const savedName = 'Private offline workspace'
const paneName = 'Private offline pane'

async function seedInventory(page, cwd) {
  step('save a non-starting workspace before enrollment')
  const saved = await page.evaluate(async ({ cwd, savedName, paneName }) => {
    const { useSavedWorkspacesStore: store } = await import('/src/store/saved-workspaces-store.ts')
    const id = crypto.randomUUID()
    store.getState().save([{
      id, cwd, name: savedName, updatedAt: Date.now(), worktreeMode: false,
      layout: { type: 'leaf', cwd, name: paneName, agentId: 'terminal', shellId: 'pwsh' },
    }])
    return store.getState().entries.some((w) => w.id === id && !w.autoOpen)
  }, { cwd, savedName, paneName })
  assert(saved)
}

async function checkInventory(mobile, visible) {
  const heading = mobile.getByRole('heading', { name: 'Workspaces', exact: true })
  if (visible) {
    await heading.waitFor()
    const saved = button(mobile, 'Saved')
    await until(() => saved.isEnabled())
    if (await saved.getAttribute('aria-pressed') !== 'true') await saved.click()
    await mobile.getByRole('heading', { name: savedName, exact: true }).waitFor()
    await text(mobile, paneName).waitFor()
  } else {
    assert.equal(await heading.count(), 0)
    if (taskMonitor) assert.equal(await button(mobile, 'Tasks').count(), 0)
    assert.equal(await mobile.getByText(savedName).count(), 0)
    assert.equal(await mobile.getByText(paneName).count(), 0)
    assert.equal(await mobile.locator('button.row').count(), 0)
  }
}

async function openRemote(page) {
  await button(page, 'Settings').dispatchEvent('click')
  await button(page, 'Remote control').dispatchEvent('click')
}

async function verifySavedPair(page, mobile, relay) {
  step('pause desktop connection and clear mobile inventory')
  const joins = relay.joins
  await button(page, 'Disconnect').dispatchEvent('click')
  await button(page, 'Resume remote control').waitFor()
  await mobile.getByText(/Connecting to PC/).waitFor()
  await until(() => relay.phoneClosed)
  await checkInventory(mobile, false)

  // Reload before opening a pane. The new renderer has no in-memory key
  // and startRemote must read the real DPAPI-protected device from disk.
  step('reload paused desktop and restore paired credentials')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await openRemote(page)
  await button(page, 'Revoke phone').waitFor()
  step('authenticate saved phone against restored desktop')
  await text(page, 'Phone connected').waitFor()
  assert(relay.joins > joins)
  await checkInventory(mobile, true)
  await button(page, 'Close settings').dispatchEvent('click')
}

async function pairPhone(page, mobile, relay, navigate) {
  step('enable via desktop settings')
  await openRemote(page)
  await button(page, 'Enable remote control').dispatchEvent('click')
  const enrollment = await until(() => relay.enrollment)
  step('verify initial registration QR appears at opt-in')
  const setup = await readQr(page, 'setup', enrollment)
  step('verify Sign in and Copy sign-in link use the original registration')
  const copied = await copiedFragment(page, enrollment, button)
  step(hosted ? 'register and request pairing from a single scan' : 'register PC from the copied link')
  await navigate(hosted ? setup : copied)
  await text(mobile, enrollment.slice(0, 8)).waitFor()
  await button(mobile, 'Register this PC').click()
  await text(page, 'Online').first().waitFor()
  if (!hosted) {
    step('render and open the separate pairing QR after copied registration')
    await button(page, 'Pair a phone').dispatchEvent('click')
    await navigate(await readQr(page, 'pair'))
  }
  step('check desktop approval request and matching phone code')
  const approval = page.getByRole('button', { name: /^Approve matching code/ })
  const desktopCode = (await approval.innerText()).match(/^Approve matching code · (.+)$/)?.[1]
  assert(desktopCode && (hosted ? /^\d{5} \d{5}$/ : /^[0-9a-f]{8}$/).test(desktopCode))
  const notice = mobile.getByRole('status').filter({ hasText: 'Pairing code' })
  await notice.waitFor()
  const message = await notice.evaluate((element) => {
    const copy = element.cloneNode(true)
    copy.querySelector('button')?.remove()
    return copy.textContent.trim()
  })
  assert(message === 'Pairing code ' + desktopCode)
  await checkInventory(mobile, false)
  step('approve phone and wait for authenticated workspaces')
  await approval.dispatchEvent('click')
  await text(page, 'Phone connected').waitFor()
  await checkInventory(mobile, true)
}

async function openFixture(page, bin, { cwd, id, name, agentId }) {
  step('verify native agent and shell resolutions')
  const { shell, agents } = await page.evaluate(async () => {
    const { invoke } = window.__TAURI_INTERNALS__
    const shells = await invoke('list_available_shells')
    return {
      shell: shells.find((s) => s.id === 'pwsh'),
      agents: await invoke('list_available_agents'),
    }
  })
  assert.equal(shell.detectedPath.toLowerCase(), join(bin, 'pwsh.exe').toLowerCase())
  for (const agent of agents.filter((a) => a.available))
    assert(agent.detectedPath.toLowerCase().startsWith(bin.toLowerCase() + '\\'))
  assert(agents.some((a) => a.id === 'codex' && a.available))
  const selected = agents.find((a) => a.id === agentId && a.available)
  const executable = agentId === 'claude-code' ? 'claude.exe' : 'codex.exe'
  assert.equal(selected?.detectedPath.toLowerCase(), join(bin, executable).toLowerCase())
  step(hosted ? 'spawn hosted PTY' : 'spawn in-process PTY')
  // Use normal renderer actions for fixture setup. No injected terminal,
  // agent status, IPC results, remote messages or transcript readers.
  const tid = await page.evaluate(async ({ hosted, id, cwd, name, agentId }) => {
    await window.__TAURI_INTERNALS__.invoke('terminal_host_set_settings', { settings: { enabled: hosted } })
    const { useTerminalPrefStore } = await import('/src/store/terminal-pref-store.ts')
    const { useAppStore } = await import('/src/store/app-store.ts')
    useTerminalPrefStore.getState().setShellId('pwsh')
    useAppStore.getState().createWorkspace({
      name, cwd, terminalCount: 0, agentIds: [],
      resumePanes: [{ agentId, sessionId: id, cwd }],
    })
    return useAppStore.getState().workspaces.at(-1).layout.terminalId
  }, { hosted, id, cwd, name, agentId })
  await until(() => page.evaluate(async (tid) => {
    const { readScreenText } = await import('/src/lib/terminal-registry.ts')
    return readScreenText(tid, true).includes('Native fixture ready')
  }, tid))
  step('verify host mode and bracketed paste')
  const status = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('terminal_host_status'))
  assert.equal(status.enabled, hosted)
  assert.equal(status.connected, hosted)
  assert(!status.error && !status.priorityUnsupported)
  await until(() => page.evaluate(async (tid) => {
    const { getTerminalDraftInfo } = await import('/src/lib/terminal-registry.ts')
    return getTerminalDraftInfo(tid)?.bracketed
  }, tid))
  return tid
}

async function exercise({ page, mobile, cwd, id, bin, catalog, claude, queueId }) {
  const relay = await localRelay()
  try {
    step('WebView2 app and mobile transport')
    await relay.desktop(page)
    if (!taskMonitor) {
      step('record synthetic media in blank Playwright Chromium page')
      await seedMedia(mobile, cwd)
    }
    const navigate = await relay.mobile(mobile)
    // Install Playwright's browser WebSocket routing before the renderer boots.
    step('reload renderer with socket routes installed')
    const startupMs = 60000
    const deadline = Date.now() + startupMs
    await page.reload({ waitUntil: 'domcontentloaded', timeout: startupMs })
    step('wait for initial Settings control after cold Vite startup')
    await button(page, 'Settings').waitFor({ timeout: Math.max(1, deadline - Date.now()) })
    await seedInventory(page, cwd)
    await pairPhone(page, mobile, relay, navigate)
    if (taskMonitor) {
      await button(page, 'Close settings').dispatchEvent('click')
      await checkTaskMonitor({ page, mobile, cwd, queueId, hosted, step, until })
      return
    }
    await verifySavedPair(page, mobile, relay)
    step('save an empty Codex profile in isolated app data')
    const profile = await seedProfile(page)
    if (process.argv.includes('--questions')) {
      await writeFile(join(cwd, 'picker.test'), '', { flag: 'wx' })
      await openFixture(page, bin, { cwd, id, agentId: 'codex', name: 'Offline native' })
      await button(mobile, 'Open').click()
      await mobile.locator('button.row').getByText(activeTitle, { exact: true }).click()
      step('answer consecutive Codex questions from Chat without touching the message draft')
      const input = mobile.getByLabel('Message codex', { exact: true })
      await input.fill('draft while answering')
      await writeFile(join(cwd, 'ask-question.test'), '', { flag: 'wx' })
      await mobile.getByRole('radio', { name: /Slow/ }).check()
      await button(mobile, 'Send answer').click()
      step('verify the second question arrived')
      await text(mobile, 'Second route?').waitFor()
      await mobile.getByRole('radio', { name: /Fast/ }).check()
      await button(mobile, 'Send all').click()
      step('verify the ordered receipt, exact keys and preserved draft')
      await text(mobile, 'Submitted').waitFor()
      assert.equal(await input.inputValue(), 'draft while answering')
      assert.equal(await readFile(join(cwd, 'prompt-verdict-' + id + '.txt'), 'utf8'), 'answers received')
      step('open the Claude question fixture and leave an unsent draft')
      await writeFile(join(claude.cwd, 'picker.test'), '', { flag: 'wx' })
      const terminal = await openFixture(page, bin, claude)
      await button(mobile, 'Show session controls').click()
      await button(mobile, 'Back to workspaces').click()
      await card(mobile, claude.name).locator('button.row:has([data-state="idle"])').getByText('Check translations').click()
      const draft = mobile.locator('.composer textarea')
      await draft.fill('Claude draft')
      await writeFile(join(claude.cwd, 'ask-question.test'), '', { flag: 'wx' })
      await until(() => page.evaluate(async tid =>
        (await import('/src/lib/terminal-registry.ts')).readScreenText(tid, true).includes('Downloads'), terminal))
      await page.evaluate(async tid => {
        const { noteAgentHook } = await import('/src/lib/terminal-registry.ts')
        noteAgentHook(tid, 'blocked', [{ options: 2, multiSelect: false }, { options: 2, multiSelect: true }])
      }, terminal)
      step('choose a Claude radio option')
      await mobile.getByRole('radio', { name: /Downloads/ }).check()
      await button(mobile, 'Send answer').click()
      step('choose two Claude checkboxes')
      await mobile.getByRole('checkbox', { name: /Summary/ }).check()
      await mobile.getByRole('checkbox', { name: /Charts/ }).check()
      await button(mobile, 'Send answer').click()
      step('review and submit the Claude batch')
      await mobile.locator('.question-form legend').filter({ hasText: 'Summary, Charts' }).waitFor()
      await button(mobile, 'Send all').click()
      await text(mobile, 'Submitted').waitFor()
      assert.equal(await draft.inputValue(), 'Claude draft')
      assert.equal(await readFile(join(claude.cwd, 'prompt-verdict-' + claude.id + '.txt'), 'utf8'), 'answers received')
      return
    }
    await seedFiles(cwd, id)
    const tid = await openFixture(page, bin, { cwd, id, agentId: 'codex', name: 'Offline native' })
    await button(mobile, 'Open').click()
    const original = await checkCatalog({ page, mobile, catalog, step, until })
    await checkControls({ page, mobile, cwd, original, profile, step, until })
    step('list original idle pane')
    await original.locator('button.row:has([data-state="idle"])').getByText(activeTitle, { exact: true }).click()
    await checkHistory(mobile, step)
    await checkAgents(mobile, step, 'codex')
    step('redraw chat after a new local rollout turn')
    await catalog.appendTurn()
    await text(mobile, 'Offline history updated').waitFor()
    await checkFiles(mobile, cwd, step, until)
    const ack = await checkSteering(mobile, 'codex', step, cwd)
    const preview = await checkMedia({ page, mobile, tid, until, step, relay })
    step('disconnect and reconnect using saved key')
    const before = relay.joins
    relay.disconnect()
    await mobile.getByText(/Connecting to PC/).waitFor()
    await preview.waitFor({ state: 'detached' })
    await ack.waitFor()
    assert(relay.joins > before)
    step('check restored live output and single delivery after reconnect')
    await button(mobile, 'Show session controls').click()
    await button(mobile, 'Chat').click()
    await text(mobile, 'Offline history updated').waitFor()
    await catalog.appendTurn(true)
    await checkInlineImage(mobile, step, 'Codex')
    await button(mobile, 'Show session controls').click()
    await button(mobile, 'Live output').click()
    await ack.waitFor()
    const verdict = (session, dir = cwd) => readFile(join(dir, 'prompt-verdict-' + session + '.txt'), 'utf8')
    async function checkDelivery() {
      assert.equal(await verdict(id), 'prompt and steering once')
      assert.equal(await verdict(catalog.recentId), 'no input')
    }
    await checkDelivery()
    step('open separate offline Claude workspace')
    await openFixture(page, bin, claude)
    assert.equal(await verdict(claude.id, claude.cwd), 'no input')
    await copyFile(join(cwd, 'offline-screen.png'), join(claude.cwd, 'offline-screen.png'))
    await checkClaude(page, mobile, claude, step)
    await checkDelivery()
    assert.equal(await verdict(claude.id, claude.cwd), 'prompt and steering once')
    await checkPaneResume({ page, mobile, claude, step, until })
    step('revoke phone and reject a new handshake')
    await openRemote(page)
    const connected = relay.joins
    await button(page, 'Revoke phone').dispatchEvent('click')
    await button(page, 'Pair a phone').waitFor()
    await mobile.getByText(/Connecting to PC/).waitFor()
    step('verify persisted phone key removal and denied retry')
    await until(() => page.evaluate(async () => {
      const { remoteSecret } = await import('/src/tauri/remote.ts')
      const device = JSON.parse(await remoteSecret())
      return !!device.id && !!device.token && !device.secret
    }))
    await until(() => relay.joins > connected)
    await until(() => relay.phoneClosed)
    assert.equal(await mobile.locator('.thread, textarea').count(), 0)
    await checkInventory(mobile, false)
    assert.equal(await text(page, 'Phone connected').count(), 0)
    await checkDelivery()
    assert.equal(await verdict(claude.id, claude.cwd), 'prompt and steering once')
    step('disable and verify native credential deletion')
    await button(page, 'Turn off and forget credentials').dispatchEvent('click')
    await button(page, 'Enable remote control').waitFor()
    await until(() => page.evaluate(async () => {
      const { remoteSecret } = await import('/src/tauri/remote.ts')
      return (await remoteSecret()) === ''
    }))
  } finally {
    relay.close()
  }
}

try {
  step('prepare isolated no-speech debug build and synthetic fixture')
  await run(process.argv[2], hosted, step, exercise, { tasks: taskMonitor, phone: true })
  console.log('native remote passed')
} catch (error) {
  const line = error?.stack?.match(/\/native\/((?:environment|run|relay|catalog|claude|resume|switch|controls|media|files|enrollment|task-monitor)\.mjs:\d+:\d+)/)?.[1] ?? ''
  const kind = ['Error', 'TypeError', 'AssertionError', 'TimeoutError'].find((name) => name === error?.name)
  console.error('native remote failed during ' + stage, kind ?? 'failure', line)
  process.exitCode = 1
}
