// See README.md. Log only known stage names; Playwright errors can include
// private enrollment links, QR values or verification codes.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { run, until } from './environment.mjs'
import { checkCatalog } from './catalog.mjs'
import { checkControls } from './controls.mjs'
import { checkClaude } from './claude.mjs'
import { localRelay } from './relay.mjs'

const hosted = process.argv.includes('--host')
let stage
function step(name) {
  stage = name
  console.log('native remote | ' + name)
}
const button = (page, name) => page.getByRole('button', { name, exact: true })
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
  if (visible) {
    await mobile.getByRole('heading', { name: new RegExp(savedName) }).waitFor()
    await text(mobile, paneName).waitFor()
  } else {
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
  await mobile.getByRole('heading', { name: 'Sessions', exact: true }).waitFor()
  assert(relay.joins > joins)
  await checkInventory(mobile, true)
  await button(page, 'Close settings').dispatchEvent('click')
}

async function pairPhone(page, mobile, relay, navigate) {
  step('enable via desktop settings')
  await openRemote(page)
  await button(page, 'Enable remote control').dispatchEvent('click')
  const enrollment = await until(() => relay.enrollment)
  assert.match(enrollment, /^[0-9a-f]{64}$/)
  step('register PC via browser with matching code')
  await button(page, 'Sign in to Rudelbruder · ' + enrollment.slice(0, 8)).waitFor()
  // Never open the system browser. Use the actual pending registration.
  await navigate('enroll=' + enrollment)
  await text(mobile, enrollment.slice(0, 8)).waitFor()
  await button(mobile, 'Register this PC').click()
  await text(page, 'Online').first().waitFor()
  step('render pairing QR in desktop settings')
  await button(page, 'Pair a phone').dispatchEvent('click')
  await page.locator('section svg[width="230"]').waitFor()
  const qr = await page.evaluate(async () => {
    const { useRemote } = await import('/src/remote/desktop.ts')
    return useRemote.getState().qr
  })
  assert.equal(new URL(qr).origin, 'https://swarmterm.rudelbruder.de')
  const fragment = new URL(qr).hash.slice(1)
  assert.match(fragment, /^pair=[0-9a-f]{64}\.[0-9a-f]{64}$/)
  step('open QR payload and wait for desktop approval request')
  await navigate(fragment)
  const approval = page.getByRole('button', { name: /^Approve matching code/ })
  const desktopCode = (await approval.innerText()).match(/^Approve matching code · ([0-9a-f]{8})$/)
  assert(desktopCode)
  step('compare exact phone status code with desktop code')
  const notice = mobile.getByRole('status').filter({ hasText: 'Pairing code' })
  await notice.waitFor()
  const message = await notice.evaluate((element) => {
    const copy = element.cloneNode(true)
    copy.querySelector('button')?.remove()
    return copy.textContent.trim()
  })
  const mobileCode = message.match(/^Pairing code · ([0-9a-f]{8})$/)
  assert(mobileCode && mobileCode[1] === desktopCode[1])
  await checkInventory(mobile, false)
  step('approve phone and wait for authenticated session list')
  await approval.dispatchEvent('click')
  await text(page, 'Phone connected').waitFor()
  await mobile.getByRole('heading', { name: 'Sessions', exact: true }).waitFor()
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
}

async function exercise({ page, mobile, cwd, id, bin, catalog, claude }) {
  const relay = await localRelay()
  try {
    step('WebView2 app and mobile transport')
    await relay.desktop(page)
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
    await verifySavedPair(page, mobile, relay)
    await openFixture(page, bin, { cwd, id, agentId: 'codex', name: 'Offline native' })
    const original = await checkCatalog({ page, mobile, catalog, step, until })
    await checkControls({ page, mobile, cwd, original, step, until })
    step('list original idle pane')
    await original.locator('button.row:has([data-state="idle"])').filter({ hasText: 'codex' }).click()
    step('read real rollout')
    await text(mobile, 'Offline history from user').waitFor()
    await text(mobile, 'Offline history from assistant').waitFor()
    step('redraw chat after a new local rollout turn')
    await catalog.appendTurn()
    await text(mobile, 'Offline history updated').waitFor()
    step('read live ConPTY')
    await button(mobile, 'Live output').click()
    await mobile.locator('pre').filter({ hasText: 'Native fixture ready' }).waitFor()
    step('send exact bracketed prompt and verify agent acknowledgement')
    await mobile.locator('textarea').fill('offline ping')
    await button(mobile, 'Send').click()
    const ack = mobile.locator('pre').filter({ hasText: 'Native fixture acknowledged' })
    await ack.waitFor()
    await mobile.waitForFunction(() => document.querySelector('textarea')?.value === '')
    step('disconnect and reconnect using saved key')
    const before = relay.joins
    relay.disconnect()
    await mobile.getByText(/Connecting to PC/).waitFor()
    await ack.waitFor()
    assert(relay.joins > before)
    step('check restored live output and single delivery after reconnect')
    await button(mobile, 'Chat').click()
    await text(mobile, 'Offline history updated').waitFor()
    await button(mobile, 'Live output').click()
    await ack.waitFor()
    const verdict = (session, dir = cwd) => readFile(join(dir, 'prompt-verdict-' + session + '.txt'), 'utf8')
    async function checkDelivery() {
      assert.equal(await verdict(id), 'accepted once')
      assert.equal(await verdict(catalog.recentId), 'no input')
    }
    await checkDelivery()
    step('open separate offline Claude workspace')
    await openFixture(page, bin, claude)
    assert.equal(await verdict(claude.id, claude.cwd), 'no input')
    await checkClaude(mobile, claude, step)
    await checkDelivery()
    assert.equal(await verdict(claude.id, claude.cwd), 'accepted once')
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
    assert.equal(await verdict(claude.id, claude.cwd), 'accepted once')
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
  await run(process.argv[2], hosted, step, exercise)
  console.log('native remote passed')
} catch (error) {
  const line = error?.stack?.match(/\/native\/((?:environment|run|relay|catalog|claude|controls)\.mjs:\d+:\d+)/)?.[1] ?? ''
  const kind = ['Error', 'TypeError', 'AssertionError', 'TimeoutError'].find((name) => name === error?.name)
  console.error('native remote failed during ' + stage, kind ?? 'failure', line)
  process.exitCode = 1
}
