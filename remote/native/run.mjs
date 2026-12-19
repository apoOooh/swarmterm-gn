// See README.md. Log only known stage names; Playwright errors can include
// private enrollment links, QR values or verification codes.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { run, until } from './environment.mjs'
import { localRelay } from './relay.mjs'

const hosted = process.argv.includes('--host')
let stage
function step(name) {
  stage = name
  console.log('native remote | ' + name)
}
const button = (page, name) => page.getByRole('button', { name, exact: true })
const text = (page, value) => page.getByText(value, { exact: true })

async function exercise({ page, mobile, cwd, id, bin }) {
  const relay = await localRelay()
  try {
    step('WebView2 app and mobile transport')
    await relay.desktop(page)
    const navigate = await relay.mobile(mobile)
    // Install Playwright's browser WebSocket routing before the renderer boots.
    await page.reload({ waitUntil: 'domcontentloaded' })
    await button(page, 'Settings').waitFor()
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
    step(hosted ? 'spawn hosted PTY' : 'spawn in-process PTY')
    // Use normal renderer actions for fixture setup. No injected terminal,
    // agent status, IPC results, remote messages or transcript readers.
    const tid = await page.evaluate(async ({ hosted, id, cwd }) => {
      await window.__TAURI_INTERNALS__.invoke('terminal_host_set_settings', { settings: { enabled: hosted } })
      const { useTerminalPrefStore } = await import('/src/store/terminal-pref-store.ts')
      const { useAppStore } = await import('/src/store/app-store.ts')
      useTerminalPrefStore.getState().setShellId('pwsh')
      useAppStore.getState().createWorkspace({
        name: 'Offline native', cwd, terminalCount: 0, agentIds: [],
        resumePanes: [{ agentId: 'codex', sessionId: id, cwd }],
      })
      return useAppStore.getState().workspaces.at(-1).layout.terminalId
    }, { hosted, id, cwd })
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

    step('enable via desktop settings')
    await button(page, 'Settings').dispatchEvent('click')
    await button(page, 'Remote control').dispatchEvent('click')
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
    step('pair phone and compare verification codes')
    await button(page, 'Pair a phone').dispatchEvent('click')
    await page.locator('section svg[width="230"]').waitFor()
    const qr = await page.evaluate(async () => {
      const { useRemote } = await import('/src/remote/desktop.ts')
      return useRemote.getState().qr
    })
    const fragment = new URL(qr).hash.slice(1)
    assert.match(fragment, /^pair=[0-9a-f]{64}\.[0-9a-f]{64}$/)
    await navigate(fragment)
    const approval = page.getByRole('button', { name: /^Approve matching code/ })
    const code = (await approval.innerText()).slice(-8)
    assert.match(code, /^[0-9a-f]{8}$/)
    await text(mobile, 'Pairing code · ' + code).waitFor()
    assert.equal(await mobile.locator('.row').count(), 0)
    await approval.dispatchEvent('click')
    await text(page, 'Phone connected').waitFor()
    step('list idle pane and read real rollout')
    await text(mobile, 'Offline native').waitFor()
    await mobile.locator('button.row').filter({ hasText: 'idle' }).click()
    await text(mobile, 'Offline history from user').waitFor()
    await text(mobile, 'Offline history from assistant').waitFor()
    step('read live ConPTY and send exact framed prompt')
    await button(mobile, 'Live output').click()
    await mobile.locator('pre').filter({ hasText: 'Native fixture ready' }).waitFor()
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
    step('revoke phone and reject a new handshake')
    const connected = relay.joins
    await button(page, 'Revoke phone').dispatchEvent('click')
    await button(page, 'Pair a phone').waitFor()
    await mobile.getByText(/Connecting to PC/).waitFor()
    await until(() => relay.joins > connected)
    await until(() => relay.phoneClosed)
    assert.equal(await mobile.locator('.thread, textarea').count(), 0)
    assert.equal(await text(page, 'Phone connected').count(), 0)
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
  const line = error?.stack?.match(/\/native\/((?:environment|run|relay)\.mjs:\d+:\d+)/)?.[1] ?? ''
  const kind = ['Error', 'TypeError', 'AssertionError', 'TimeoutError'].find((name) => name === error?.name)
  console.error('native remote failed during ' + stage, kind ?? 'failure', line)
  process.exitCode = 1
}
