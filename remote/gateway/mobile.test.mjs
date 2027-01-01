import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { chromium, firefox, webkit } from '@playwright/test'
import { phone, inventory, history, pendingChat } from './mobile-fixture.mjs'

import { registerAgentLinks } from './mobile-agent-links.mjs'
import { registerAgents } from './mobile-agents.mjs'
import { registerNavigation } from './mobile-navigation.mjs'
import { registerResume } from './mobile-resume.mjs'
import { registerAccounts } from './mobile-accounts.mjs'
import { registerFiles } from './mobile-files.mjs'
import { registerSlash } from './mobile-slash.mjs'
import { registerCli } from './mobile-cli.mjs'
import { registerComposer } from './mobile-composer.mjs'
import { registerInput } from './mobile-input.mjs'
import { registerDelivery } from './mobile-delivery.mjs'
import { registerLayout } from './mobile-layout.mjs'
import { registerDisplay } from './mobile-display.mjs'
import { registerMedia } from './mobile-media.mjs'
import { registerData } from './mobile-data.mjs'
import { registerFormat } from './mobile-format.mjs'
import { registerHistory } from './mobile-history.mjs'
import { confirmation, registerConfirmations } from './mobile-confirmations.mjs'
import { registerActivity } from './mobile-activity.mjs'
import { registerConnection } from './mobile-connection.mjs'
import { registerTools } from './mobile-tools.mjs'
import { registerTaskControl } from './mobile-task-control.mjs'
import { registerTasks } from './mobile-tasks.mjs'
import { registerAdmin } from './mobile-admin.mjs'
import { registerPush } from './mobile-push.mjs'
import { registerPwa } from './mobile-pwa.mjs'

const engine = process.env.REMOTE_BROWSER ?? 'chromium'
const browserType = [chromium, firefox, webkit].find((type) => type.name() === engine)
if (!browserType) throw new Error('REMOTE_BROWSER must be chromium, firefox or webkit')

let browser
before(async () => { browser = await browserType.launch() })
after(async () => { await browser?.close() })

function mobile(name, run, options) {
  test(name, { timeout: 45000 }, async (t) => run(await phone(t, browser, options)))
}

registerAgents(mobile)
registerAgentLinks(mobile)
registerNavigation(mobile)
registerResume(mobile)
registerAccounts(mobile)
registerComposer(mobile)
registerSlash(mobile)
registerCli(mobile)
registerFiles(mobile)
registerInput(mobile)
registerDelivery(mobile)
registerFormat(mobile)
registerLayout(mobile)
registerDisplay(mobile)
registerMedia(mobile)
registerData(mobile)
registerHistory(mobile)
registerConfirmations(mobile)
registerActivity(mobile)
registerConnection(mobile)
registerTools(mobile)
registerTasks(mobile)
registerAdmin(mobile)
registerTaskControl(mobile)
registerPush(mobile)
registerPwa(mobile)

const button = (page, name) => page.getByRole('button', { name, exact: true })
const back = async page => {
  if (await page.locator('.session-toggle[aria-expanded=false]').isVisible()) await button(page, 'Show session controls').tap()
  await button(page, 'Back to workspaces').click()
}
const actions = (page) => page.getByLabel(/^Workspace actions for SwarmTerm GN /)
const requests = (f, op) => f.requests.filter((q) => q.op === op)
async function chat(page) {
  await page.getByText('Remote access', { exact: true }).click()
  await page.getByText('All tests passed.').waitFor()
}

function delay(f, op) {
  const request = Promise.withResolvers()
  f.respond = (q) => request.resolve(q)
  // Validate on consumption, even if the request arrived before the click resolved.
  return async () => {
    const q = await request.promise
    assert.equal(q.op, op)
    return q
  }
}

test('phone teardown lets a pending device list finish before disposing its response', { timeout: 45000 }, async (t) => {
  const f = await phone(t, browser)
  const started = Promise.withResolvers()
  const closed = f.page.waitForEvent('close')
  let count
  f.listed = async (response) => {
    started.resolve()
    // Hold a real loopback response until the page goes away during teardown.
    await closed
    count = (await response.json()).length
  }
  await f.page.evaluate(() => {
    const request = new XMLHttpRequest()
    request.open('GET', '/api/devices')
    request.send()
  })
  await started.promise
  // phone() registered the teardown hook first.
  t.after(() => assert.equal(count, 1))
})

mobile('phone teardown keeps page interceptors until pending polls stop', async ({ page }) => {
  await page.route('**/api/devices', route => route.fulfill({ json: [] }))
  // Finish the test with requests still arriving at the page interceptor.
  // Unrouting a live page used to produce unhandled duplicate responses.
  await page.evaluate(() => {
    for (let i = 0; i < 12; i++) {
      const request = new XMLHttpRequest()
      request.open('GET', '/api/devices')
      request.send()
    }
  })
})

mobile('phone pairs, reads chat, sends to the selected generation, reconnects and reads live output', async (f) => {
  const { page } = f
  await chat(page)
  if (process.env.REMOTE_SCREEN) await page.screenshot({ path: process.env.REMOTE_SCREEN })
  await page.getByLabel('Message codex').fill('Review again')
  await button(page, 'Send').tap()
  await page.waitForFunction(() => document.querySelector('textarea')?.value === '')
  f.disconnect()
  await page.getByText(/Connecting to PC/).waitFor()
  await page.getByText('All tests passed.').waitFor()
  await button(page, 'Show session controls').tap()
  await button(page, 'Live output').click()
  await page.getByText('12 passed').waitFor()
  const writes = requests(f, 'prompt.send')
  assert.equal(writes.length, 1)
  const { workspaceId, paneId, generation, text } = writes[0]
  assert.deepEqual({ workspaceId, paneId, generation, text },
    { workspaceId: 'w', paneId: 'p', generation: 'g1', text: 'Review again' })
})

mobile('narrow chat keeps drafts, ignores old history and scrolls to latest', async (f) => {
  const { page } = f
  await chat(page)
  async function checkComposer() {
    const layout = await page.getByRole('button', { name: 'Send', exact: true }).evaluate((button) => {
      const label = document.createRange()
      label.selectNodeContents(button)
      const box = button.getBoundingClientRect()
      return {
        lines: label.getClientRects().length,
        fits: button.scrollWidth <= button.clientWidth && box.right <= innerWidth,
        tappable: box.width >= 44 && box.height >= 44,
      }
    })
    assert.deepEqual(layout, { lines: 1, fits: true, tappable: true })
  }
  await checkComposer()
  const pending = delay(f, 'thread.get')
  await page.setViewportSize({ width: 320, height: 480 })
  await checkComposer()
  await page.locator('textarea').fill('Review again')
  await page.getByText('Earlier messages').click()
  await button(page, 'Show session controls').click()
  await page.getByText('Live output', { exact: true }).click()
  await page.getByText('12 passed').waitFor()
  const earlier = await pending()
  assert.equal(earlier.generation, 'g1')
  await button(page, 'Show session controls').tap()
  await button(page, 'Chat').click()
  await page.getByText('All tests passed.').waitFor()
  await f.push({ id: earlier.id, ...history('Stale history', '0') })
  f.respond = () => history('Previous response. '.repeat(100), '0')
  assert.equal(await page.locator('textarea').inputValue(), 'Review again')
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320)
  await page.getByText('Earlier messages').click()
  await page.getByText('↓ Latest').click()
  await page.setViewportSize({ width: 320, height: 340 })
  await page.locator('textarea').fill('Unconfirmed')
  // Finish the keyboard layout and the transcript's ResizeObserver before
  // simulating a reader scrolling away from the latest message.
  await button(page, 'Show session controls').waitFor()
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await page.waitForFunction(() => {
    const thread = document.querySelector('.thread')
    return thread.scrollHeight - thread.scrollTop - thread.clientHeight < 2 &&
      document.querySelector('footer').getBoundingClientRect().bottom <= innerHeight
  })
  assert.equal(await page.locator('.latest').count(), 0)
  assert.equal(await page.getByText('Stale history').count(), 0)

  // A reader who scrolls back must keep their place through a resize and a new page.
  const thread = page.locator('.thread')
  await thread.evaluate((el) => { el.scrollTop = 100 })
  await button(page, '↓ Latest').waitFor()
  const beforeResize = await thread.evaluate((el) => el.clientHeight)
  await page.setViewportSize({ width: 320, height: 480 })
  await page.waitForFunction((height) => document.querySelector('.thread').clientHeight > height, beforeResize)
  await f.push({
    id: 'content', target: 'w/p', generation: 'g1',
    ...history('Updated response. '.repeat(60), '3'),
  })
  await page.getByText(/Updated response/).waitFor()
  assert.ok(Math.abs(await thread.evaluate((el) => el.scrollTop) - 100) < 2)
  await button(page, '↓ Latest').click()
  await f.push({
    id: 'content', target: 'w/p', generation: 'g1',
    ...history('New response. '.repeat(180), '4'),
  })
  await page.getByText(/New response/).waitFor()
  await page.waitForFunction(() => {
    const el = document.querySelector('.thread')
    return el.scrollHeight - el.scrollTop - el.clientHeight < 2
  })
})

mobile('lost acknowledgement preserves the draft without resending after reconnect', async (f) => {
  const { page } = f
  await chat(page)
  f.respond = () => { f.disconnect() }
  await page.locator('textarea').fill('Unconfirmed')
  await button(page, 'Send').click()
  await page.getByText(/Connecting to PC/).waitFor()
  assert.equal(await page.getByLabel('Unsent draft').inputValue(), 'Unconfirmed')
  await page.getByText('All tests passed.').waitFor({ timeout: 10000 })
  assert.equal(await page.locator('textarea').inputValue(), 'Unconfirmed')
  assert.equal(requests(f, 'prompt.send').length, 1)
})

mobile('reauthentication in a separate tab restores the original unsent draft', async (f) => {
  const { page } = f
  await chat(page)
  await page.locator('textarea').fill('Unconfirmed')
  f.expired = true
  f.disconnect()
  await page.getByText(/Session expired/).waitFor({ timeout: 10000 })
  const popup = page.context().waitForEvent('page', { timeout: 15000 })
  await page.getByText('Sign in again', { exact: true }).click()
  const auth = await popup
  await auth.getByText(/Return to your original tab/).waitFor({ timeout: 15000 })
  assert.equal(await auth.evaluate(() => sessionStorage.getItem('reauth')), null)
  await auth.close()
  await page.getByText('All tests passed.').waitFor({ timeout: 10000 })
  assert.equal(await page.locator('textarea').inputValue(), 'Unconfirmed')
  assert.equal(requests(f, 'prompt.send').length, 0)
})

mobile('search and reconnect preserve a parked draft without scanning recent sessions', async (f) => {
  const { page } = f
  await page.setViewportSize({ width: 320, height: 480 })
  const search = page.getByRole('searchbox')
  await search.fill('unknown session')
  await page.getByText('No matching workspaces or panes.').waitFor()
  await page.getByText('Clear search').click()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320)
  assert.equal(requests(f, 'session.list').length, 0)
  await chat(page)
  await page.getByLabel('Message codex').fill('Stay with original session')
  f.disconnect()
  await page.getByText(/Connecting to PC/).waitFor()
  await back(page)
  await page.getByText('Remote access', { exact: true }).waitFor({ timeout: 15000 })
  await page.getByRole('button', { name: /Remote access.*Codex/ }).getByText('Draft', { exact: true }).waitFor()
  await chat(page)
  assert.equal(await page.getByLabel('Message codex').inputValue(), 'Stay with original session')
})

// Same labels in different workspaces must never select the wrong terminal.
function multiWorkspace() {
  const { workspaces: [client] } = inventory()
  client.name = 'Client'
  return {
    id: 'inventory',
    workspaces: [
      client,
      {
        id: 'server', name: 'Server', saved: false,
        panes: [
          { id: 'api', name: 'Other pane', agent: 'claude-code', history: true, generation: 'api1',
            status: 'working', action: 'task-api' },
          { id: 'build', name: 'Build', agent: 'codex', history: false, generation: 'b1', status: 'blocked' },
          { id: 'shell', name: 'Console', agent: 'terminal', history: false, generation: 's1', status: 'unknown' },
        ],
      },
      {
        id: 'archive', name: 'Archive', saved: true,
        panes: [{ id: 'old', name: 'Other pane', agent: 'codex', history: true, status: 'saved' }],
      },
    ],
  }
}

const group = (page, name) => page.locator('.card').filter({
  has: page.getByRole('heading', { name, exact: true }),
})
const duplicatePane = (page, name) => group(page, name).getByRole('button', { name: /^Other pane/ })

mobile('phone scopes workspaces and keeps collapsed groups and search across a pane visit', async (f) => {
  const { page } = f
  await page.setViewportSize({ width: 320, height: 480 })
  const heading = page.getByRole('heading', { name: 'Workspaces', level: 1 })
  await heading.waitFor()
  const open = button(page, 'Open'), saved = button(page, 'Saved')
  assert.equal(await open.getAttribute('aria-pressed'), 'true')
  assert.match(await open.innerText(), /Open\s*2/i)
  assert.match(await saved.innerText(), /Saved\s*1/i)
  assert.equal(await group(page, 'Archive').count(), 0)
  const server = group(page, 'Server')
  await server.getByText('Needs input', { exact: true }).waitFor()
  await server.getByText(/Terminal.*Read only/).waitFor()
  await button(page, 'Server').tap()
  assert.equal(await server.locator('button.row').count(), 0)
  await server.getByText('Needs input', { exact: true }).waitFor()

  const search = page.getByRole('searchbox')
  await search.fill('claude code')
  await duplicatePane(page, 'Server').tap()
  await page.getByText('All tests passed.').waitFor()
  assert.equal(await heading.count(), 0)
  const watched = requests(f, 'watch').filter((q) => q.paneId)
  assert.deepEqual(watched.map((q) => [q.workspaceId, q.paneId, q.generation]), [['server', 'api', 'api1']])
  await page.getByLabel('Message claude-code').fill('Server draft')
  await back(page)
  assert.equal(await search.inputValue(), 'claude code')
  await duplicatePane(page, 'Server').getByText('Draft', { exact: true }).waitFor()
  await button(page, 'Clear search').click()
  assert.equal(await button(page, 'Server').getAttribute('aria-expanded'), 'false')
  assert.equal(await duplicatePane(page, 'Client').getByText('Draft').count(), 0)
  await saved.tap()
  assert.equal(await saved.getAttribute('aria-pressed'), 'true')
  assert.equal(await group(page, 'Client').count(), 0)
  assert.equal(await page.getByRole('button', { name: /^Recent sessions for / }).count(), 0)
  await duplicatePane(page, 'Archive').tap()
  await button(page, 'Show session controls').click()
  await button(page, 'Resume').waitFor()
  await noSendControls(page)
  await back(page)
  assert.equal(await saved.getAttribute('aria-pressed'), 'true')
  await open.tap()
  assert.equal(await button(page, 'Server').getAttribute('aria-expanded'), 'false')
  assert.ok(f.requests.every((q) => q.op === 'watch'))
}, { snapshot: multiWorkspace() })

mobile('wide navigation switches only the watched pane and locks switching during delivery', async (f) => {
  const { page } = f
  await page.setViewportSize({ width: 1100, height: 740 })
  const client = duplicatePane(page, 'Client'), server = duplicatePane(page, 'Server')
  await client.click()
  await pendingChat(f, 'other')
  assert.equal(await client.getAttribute('aria-current'), 'true')
  assert.equal(await page.getByLabel(/^Workspace actions for /).count(), 0)
  assert.equal(await page.getByRole('button', { name: /^Recent sessions for / }).count(), 0)
  await page.getByLabel('Message codex').fill('Client draft')
  await server.click()
  await page.getByText('All tests passed.').waitFor()
  assert.equal(await server.getAttribute('aria-current'), 'true')
  assert.equal(await client.getAttribute('aria-current'), null)
  await client.getByText('Draft', { exact: true }).waitFor()
  const composer = page.getByLabel('Message claude-code')
  assert.equal(await composer.inputValue(), '')
  await composer.fill('Check server')
  const pending = delay(f, 'prompt.send')
  await button(page, 'Send').click()
  const sent = await pending()
  assert.deepEqual([sent.workspaceId, sent.paneId, sent.generation, sent.action, sent.text],
    ['server', 'api', 'api1', 'task-api', 'Check server'])
  assert.ok(await client.isDisabled())
  await disabled(page, 'Back to workspaces', 'Interrupt agent', 'Send')
  await f.push({ id: sent.id, note: 'Delivered to Server' })
  await page.getByText('Delivered to Server').waitFor()
  await client.click()
  await pendingChat(f, 'other')
  assert.ok(await button(page, 'Show session controls').isVisible())
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('searchbox').waitFor({ state: 'hidden' })
  assert.equal(await page.getByLabel('Message codex').inputValue(), 'Client draft')
  assert.deepEqual(requests(f, 'watch').filter((q) => q.paneId).map((q) => [q.workspaceId, q.paneId]),
    [['w', 'other'], ['server', 'api'], ['w', 'other']])
  assert.deepEqual(f.requests.filter((q) => q.op !== 'watch'), [sent])
}, { snapshot: multiWorkspace() })

mobile('losing a workspace parks its draft without selecting a namesake pane', async (f) => {
  const { page } = f
  await duplicatePane(page, 'Server').click()
  await page.getByText('All tests passed.').waitFor()
  await page.getByLabel('Message claude-code').fill('Server only')
  f.snapshot.workspaces = f.snapshot.workspaces.filter((w) => w.id !== 'server')
  await f.push(f.snapshot)
  await page.getByText(/Session changed/).waitFor()
  await page.getByText('Previous draft').click()
  assert.equal(await page.getByLabel('Previous message').inputValue(), 'Server only')
  assert.match(await button(page, 'Open').innerText(), /Open\s*1/i)
  assert.equal(await group(page, 'Server').count(), 0)
  assert.deepEqual(requests(f, 'watch').filter((q) => q.paneId).map((q) => q.paneId), ['api'])
  await duplicatePane(page, 'Client').click()
  await pendingChat(f, 'other')
  assert.equal(await page.getByLabel('Message codex').inputValue(), '')
  assert.ok(f.requests.every((q) => q.op === 'watch'))
}, { snapshot: multiWorkspace() })

function recentItem(id) {
  return { id, name: 'Earlier project', agent: 'codex', updatedAtMs: 42 }
}
const recentButton = (page) => page.getByRole('button', { name: /^Recent sessions for SwarmTerm GN / })

function resumeSnapshot() {
  const snapshot = inventory()
  snapshot.workspaces[0].panes[1].resumeHere = 'idle-token'
  return snapshot
}

function beforeSignInSnapshot() {
  const snapshot = resumeSnapshot()
  snapshot.workspaces[0].panes[1].beforeSignIn = true
  return snapshot
}

mobile('desktop move confirms the exact idle pre-login pane at phone width', async f => {
  const { page } = f
  await page.setViewportSize({ width: 320, height: 640 })
  await chat(page)
  await button(page, 'Show session controls').tap()
  await button(page, 'Move to desktop').click()
  const dialog = confirmation(page, 'Move to desktop?')
  await button(dialog, 'Cancel').click()
  assert.equal(requests(f, 'pane.desktop').length, 0)
  await button(page, 'Show session controls').tap()
  await button(page, 'Move to desktop').click()
  const moved = delay(f, 'pane.desktop')
  await button(dialog, 'Move to desktop').click()
  await moved()
  assert.deepEqual(requests(f, 'pane.desktop').map(q => [q.workspaceId, q.paneId, q.generation, q.action, q.confirmed]),
    [['w', 'p', 'g1', 'idle-token', true]])
}, { snapshot: beforeSignInSnapshot() })

mobile('resume in pane searches, previews and confirms the selected conversation', async f => {
  const { page } = f
  await page.setViewportSize({ width: 320, height: 640 })
  f.respond = q => {
    if (q.op === 'session.list') return { recent: [recentItem('chosen'), { ...recentItem('other'), name: 'Unrelated' }] }
    if (q.op === 'thread.get') return history('Preview of earlier work', 'preview')
    return {}
  }
  await chat(page)
  await page.getByLabel('Message codex').fill('My old draft')
  await button(page, 'Show session controls').tap()
  await button(page, 'Resume session').waitFor()
  assert.ok(await page.locator('.session-controls').evaluate(el => el.scrollWidth <= el.clientWidth))
  await button(page, 'Resume session').click()
  await page.getByText('Unrelated', { exact: true }).waitFor()
  await page.getByLabel('Search recent sessions').fill('EARLIER')
  assert.ok(await page.locator('.recent-view').evaluate(el => el.scrollWidth <= el.clientWidth))
  assert.equal(await page.getByText('Unrelated', { exact: true }).count(), 0)
  await page.getByText('Earlier project', { exact: true }).click()
  await page.getByText('Preview of earlier work').waitFor()
  const prompt = confirmation(page, 'Replace this session?')
  await button(page, 'Resume here').click()
  await button(prompt, 'Cancel').click()
  assert.equal(requests(f, 'pane.resume').length, 0)
  await button(page, 'Resume here').click()
  await button(prompt, 'Resume here').click()
  await page.getByText('Restarting this pane with the selected session.').waitFor()
  const [resume] = requests(f, 'pane.resume')
  assert.equal(requests(f, 'pane.resume').length, 1)
  assert.deepEqual([resume.workspaceId, resume.paneId, resume.generation, resume.action, resume.recentId, resume.confirmed],
    ['w', 'p', 'g1', 'idle-token', 'chosen', true])
  assert.equal(requests(f, 'session.resume').length, 0)
  f.snapshot.workspaces[0].panes[1].generation = 'restarted'
  await f.push(f.snapshot)
  await page.getByText('Previous draft', { exact: true }).click()
  assert.equal(await page.getByLabel('Previous message').inputValue(), 'My old draft')
  assert.equal(await page.getByLabel('Message codex').inputValue(), '')
}, { snapshot: resumeSnapshot() })

mobile('resume in pane cancels stale consent when desktop input changes', async f => {
  const { page } = f
  f.respond = q => q.op === 'session.list' ? { recent: [recentItem('chosen')] } : history('Preview', 'preview')
  await chat(page)
  await button(page, 'Show session controls').click()
  await button(page, 'Resume session').click()
  await page.getByText('Earlier project', { exact: true }).click()
  await button(page, 'Resume here').click()
  const prompt = confirmation(page, 'Replace this session?')
  await prompt.waitFor()
  delete f.snapshot.workspaces[0].panes[1].resumeHere
  await f.push(f.snapshot)
  await prompt.waitFor({ state: 'detached' })
  await page.getByLabel('Message codex').waitFor()
  assert.equal(requests(f, 'pane.resume').length, 0)
}, { snapshot: resumeSnapshot() })

mobile('unsent resume leaves the preview available without an uncertain outcome', async f => {
  const { page } = f
  f.respond = q => {
    if (q.op === 'session.list') return { recent: [recentItem('chosen')] }
    if (q.op === 'session.resume') return { error: 'Offline', delivery: 'unsent' }
    return history('Preview', 'preview')
  }
  await recentButton(page).click()
  await page.getByText('Earlier project', { exact: true }).click()
  await button(page, 'Resume on PC').click()
  await button(confirmation(page, 'Resume session?'), 'Resume on PC').click()
  await page.getByText('Resume request was not sent to the PC.').waitFor()
  assert.ok(await button(page, 'Resume on PC').isEnabled())
  assert.equal(await page.getByText(/Resume unconfirmed/).count(), 0)
  assert.equal(requests(f, 'session.resume').length, 1)
})

mobile('delayed resume survives Back and warns about an unconfirmed restart', async f => {
  const { page } = f
  const result = Promise.withResolvers()
  f.respond = q => {
    if (q.op === 'session.list') return { recent: [recentItem('chosen')] }
    if (q.op === 'session.resume') return result.promise
    return history('Preview', 'preview')
  }
  await recentButton(page).click()
  await page.getByText('Earlier project', { exact: true }).click()
  await button(page, 'Resume on PC').click()
  await button(confirmation(page, 'Resume session?'), 'Resume on PC').click()
  await page.getByText('Resuming session on PC…').waitFor()
  await page.goBack()
  await page.getByRole('heading', { name: 'Recent sessions' }).waitFor()
  result.resolve({ error: 'Offline' })
  await page.getByText(/Resume unconfirmed/).waitFor()
  await page.getByRole('button', { name: 'Back to workspaces' }).click()
  await page.getByText(/Resume unconfirmed/).waitFor()
  assert.equal(requests(f, 'session.resume').length, 1)
})

mobile('recent sessions respect the three-second throttle, refresh stale handles and resume with consent', async (f) => {
  const { page } = f
  let listed = 0, nextScan = 0
  const recentRequests = []
  f.respond = (q) => {
    recentRequests.push([q.op, q.workspaceId, q.recentId, q.before])
    if (q.op === 'session.list') {
      assert.ok(Date.now() >= nextScan, 'premature session scan')
      nextScan = Date.now() + 3000
      listed++
      return { recent: listed === 1 ? [] : [recentItem('handle-' + listed)] }
    }
    if (q.recentId === 'handle-2') return { error: 'Unavailable or stale target' }
    if (q.op === 'session.resume') return {}
    return q.before ? history('First entry', q.before) : history('Last entry', 'tail', 'cursor')
  }
  await chat(page)
  await page.getByLabel('Message codex').fill('Stay with original session')
  await button(page, 'Show session controls').tap()
  await back(page)
  await recentButton(page).click()
  await page.getByText('No inactive sessions found.').waitFor()
  await page.getByText('Refresh', { exact: true }).click()
  await page.getByText('Earlier project', { exact: true }).click()
  await page.getByText(/Refresh recent sessions/).waitFor()
  await page.getByText('Refresh', { exact: true }).click()
  await page.getByText('Earlier project', { exact: true }).click()
  await page.getByText('Last entry').waitFor()
  assert.equal(await page.locator('textarea').count(), 0)
  await page.getByText('Earlier messages').click()
  await page.getByText('First entry').waitFor()
  await page.getByText('Last entry').waitFor()
  const resume = page.getByRole('button', { name: 'Resume on PC' })
  await resume.click()
  const prompt = confirmation(page, 'Resume session?')
  await button(prompt, 'Cancel').click()
  assert.equal(recentRequests.length, 6)
  await resume.click()
  await button(prompt, 'Resume on PC').click()
  await page.getByText('Session resumed on PC.').waitFor()
  // Remount immediately so a component-local cooldown cannot hide a fourth scan.
  await recentButton(page).click()
  await page.getByText('Earlier project', { exact: true }).click()
  await page.getByText('Last entry').waitFor()
  await button(page, 'Back to recent sessions').click()
  await page.getByText('Earlier project', { exact: true }).waitFor()
  await back(page)
  assert.deepEqual(recentRequests, [
    ['session.list', 'w', undefined, undefined],
    ['session.list', 'w', undefined, undefined],
    ['thread.get', 'w', 'handle-2', undefined],
    ['session.list', 'w', undefined, undefined],
    ['thread.get', 'w', 'handle-3', undefined],
    ['thread.get', 'w', 'handle-3', 'cursor'],
    ['session.resume', 'w', 'handle-3', undefined],
    ['session.list', 'w', undefined, undefined],
    ['thread.get', 'w', 'handle-4', undefined],
  ])
  await page.getByText('Remote access', { exact: true }).click()
  assert.equal(await page.getByLabel('Message codex').inputValue(), 'Stay with original session')
})

mobile('reconnecting clears recent handles without silently rescanning', async (f) => {
  const { page } = f
  f.respond = () => ({ recent: [recentItem('old')] })
  await recentButton(page).click()
  await page.getByText('Earlier project', { exact: true }).waitFor()
  f.disconnect()
  await page.getByText(/Connection or workspace changed/).waitFor({ timeout: 15000 })
  await page.getByText('Remote access', { exact: true }).waitFor()
  assert.equal(requests(f, 'session.list').length, 1)
  assert.equal(await page.getByText('Earlier project', { exact: true }).count(), 0)
})

mobile('new session on an older PC pins the selected generation and closes stale choices', async (f) => {
  const { page } = f
  f.respond = () => ({ note: 'Created session' })
  await button(page, 'New session').tap()
  const dialog = page.getByRole('dialog')
  assert.equal(await dialog.getByRole('group', { name: 'Account' }).count(), 0)
  await button(dialog, 'Codex').tap()
  await button(dialog, 'Start session').tap()
  await page.getByText('Created session').waitFor()
  const created = requests(f, 'session.create')
  assert.equal(created[0].generation, 'g2')
  assert.equal(created[0].paneId, 'other')
  assert.deepEqual(Object.keys(created[0]).sort(), ['agent', 'generation', 'id', 'op', 'paneId', 'workspaceId'])
  await button(page, 'New session').tap()
  await dialog.waitFor()
  f.snapshot = inventory('changed')
  await f.push(f.snapshot)
  await dialog.waitFor({ state: 'hidden' })
  await page.getByText(/Workspace changed/).waitFor()
  assert.equal(requests(f, 'session.create').length, 1)
})

function launchInventory() {
  const snapshot = multiWorkspace()
  snapshot.splitResumeAvailable = true
  snapshot.launch = [
    { agent: 'codex', accounts: [{ id: 'c0', name: 'Default' }, { id: 'c1', name: 'Personal' }] },
    { agent: 'claude-code', accounts: [{ id: 'a0', name: 'Default' }, { id: 'a1', name: 'Team' }] },
  ]
  return snapshot
}

function freshPane(id, agent) {
  return { id, agent, generation: 'start-' + id, name: 'Fresh pane', history: false, status: 'idle' }
}

mobile('new Codex session opens in Chat from a terminal and respects a later Live output choice', async f => {
  const { page, snapshot } = f
  await page.getByText('Console', { exact: true }).tap()
  await page.getByText('12 passed').waitFor()
  await button(page, 'Show session controls').tap()
  assert.equal(await button(page, 'Chat').count(), 0)
  await button(page, 'New session').tap()
  await button(page, 'Codex').tap()
  const pending = delay(f, 'session.create')
  await button(page, 'Start session').tap()
  const q = await pending()
  const pane = freshPane('new', q.agent)
  snapshot.workspaces[1].panes.push(pane)
  await f.push({ id: q.id, created: { workspaceId: 'server', paneId: pane.id } })
  await f.push(snapshot)
  await pendingChat(f, pane.id)
  assert.ok(await page.getByLabel('Message codex').isEditable())
  await button(page, 'Show session controls').tap()
  await button(page, 'Live output').tap()
  await page.getByText('12 passed').waitFor()
  Object.assign(pane, { history: true, name: 'History ready' })
  await f.push(snapshot)
  await page.getByText('History ready', { exact: true }).waitFor()
  assert.ok(await page.getByText('12 passed').isVisible())
  await button(page, 'Back to chat').tap()
  await page.getByText('All tests passed.').waitFor()
}, { snapshot: launchInventory() })

mobile('new session and workspace stay reachable on narrow phones, with the keyboard and in the wide rail', async (f) => {
  const { page, snapshot } = f
  for (let i = 0; i < 12; i++) snapshot.workspaces.push({
    id: 'group' + i, name: 'Group ' + i, saved: false, panes: [freshPane('p' + i, 'codex')],
  })
  await f.push(snapshot)
  const list = page.locator('.workspace-directory')
  const last = group(page, 'Group 11').locator('.row')
  await last.waitFor({ state: 'attached' })
  const bar = page.getByRole('group', { name: 'Create' })
  const session = button(bar, 'New session'), workspace = button(bar, 'New workspace')
  const dialog = page.getByRole('dialog')
  async function checkBar() {
    await page.waitForFunction(() => {
      const box = document.querySelector('.create-bar').getBoundingClientRect()
      return Math.abs(box.bottom - visualViewport.height) <= 1
    })
    const before = await session.boundingBox()
    await list.evaluate((el) => { el.scrollTop = el.scrollHeight })
    assert.deepEqual(await session.boundingBox(), before)
    for (const control of [session, workspace]) {
      assert.ok(await control.evaluate((el) => {
        const box = el.getBoundingClientRect()
        return box.width >= 44 && box.height >= 44 && box.bottom <= innerHeight && box.right <= innerWidth &&
          el.scrollWidth <= el.clientWidth && el.contains(document.elementFromPoint(box.x + 8, box.y + 8))
      }))
    }
    const row = await last.boundingBox()
    assert.ok(row.y + row.height <= before.y)
  }
  for (const width of [380, 320]) {
    await page.setViewportSize({ width, height: 600 })
    await checkBar()
    const plus = button(page, 'New session in Group 11')
    await plus.tap()
    assert.ok(await dialog.evaluate((el) => el.matches(':modal') && el.contains(document.activeElement)))
    assert.equal(await dialog.getByLabel('Workspace', { exact: true }).inputValue(), 'group11')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    assert.ok(await plus.evaluate((el) => document.activeElement === el))
    await workspace.tap()
    assert.ok(await dialog.evaluate((el) => {
      const box = el.getBoundingClientRect()
      return box.y >= 0 && Math.abs(box.bottom - innerHeight) <= 1 &&
        Math.abs(box.x + box.width / 2 - innerWidth / 2) <= 1 &&
        el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth
    }))
    await button(dialog, 'Cancel').tap()
  }
  await workspace.tap()
  await dialog.getByLabel('Workspace name').fill('Narrow phone')
  await page.evaluate(() => {
    Object.defineProperties(visualViewport, {
      height: { configurable: true, value: 260 }, offsetTop: { configurable: true, value: 35 },
    })
    visualViewport.dispatchEvent(new Event('resize'))
  })
  await page.waitForFunction(() => {
    const box = document.querySelector('dialog').getBoundingClientRect()
    return box.y >= 35 && box.bottom <= 295 && Math.abs(box.bottom - 295) <= 1
  })
  await button(dialog, 'Cancel').tap()
  await page.evaluate(() => {
    delete visualViewport.height
    delete visualViewport.offsetTop
    visualViewport.dispatchEvent(new Event('resize'))
  })
  await page.setViewportSize({ width: 1100, height: 740 })
  await chat(page)
  await checkBar()
  await session.tap()
  assert.equal(await dialog.getByLabel('Workspace', { exact: true }).inputValue(), 'w')
  await button(dialog, 'Cancel').tap()
  assert.ok(f.requests.every((q) => q.op === 'watch'))
}, { snapshot: launchInventory() })

mobile('New session stays fresh on PCs without split resume support', async f => {
  await button(f.page, 'New session in Server').tap()
  await button(f.page, 'Start session').waitFor()
  assert.equal(await button(f.page, 'Resume existing').count(), 0)
  assert.equal(requests(f, 'session.list').length, 0)
}, { snapshot: { ...launchInventory(), splitResumeAvailable: undefined } })

mobile('resume in new pane restores keyboard focus after a refused split', async f => {
  const { page } = f
  f.respond = q => q.op === 'session.list'
    ? { recent: [{ ...recentItem('chosen'), account: 'c0' }] } : { error: 'Session unavailable' }
  await button(page, 'New session in Server').tap()
  const dialog = page.getByRole('dialog', { name: 'New session' })
  await button(dialog, 'Resume existing').press('Enter')
  await dialog.getByText(/up to four open profiles/).waitFor()
  await dialog.getByRole('button', { name: /Earlier project/ }).press('Enter')
  assert.equal(requests(f, 'session.list')[0].resumeQuery, undefined)
  await button(dialog, 'Resume in new pane').press('Enter')
  await dialog.getByText('Session unavailable').waitFor()
  const focus = await button(dialog, 'Refresh').evaluate(el => el === document.activeElement ? 'Refresh'
    : document.activeElement?.outerHTML.slice(0, 140))
  assert.equal(focus, 'Refresh')
  assert.ok(await button(dialog, 'Resume in new pane').isDisabled())
}, { snapshot: launchInventory() })

for (const [agent, account, label] of [['codex', 'c1', 'Personal'], ['claude-code', 'a1', 'Team']]) {
  mobile('resume in new pane preserves the ' + agent + ' account and opens only the new chat', async f => {
    const { page, snapshot } = f
    f.respond = q => q.op === 'session.list' ? { recent: [
      { ...recentItem('chosen'), agent, account },
      { ...recentItem('other'), name: 'Another conversation', account: 'c0' },
    ] } : history('Resumed chat', 'preview')
    await button(page, 'New session in Server').tap()
    const dialog = page.getByRole('dialog', { name: 'New session' })
    await button(dialog, 'Resume existing').tap()
    assert.equal(await dialog.locator('.workspace-picker').evaluate(el => getComputedStyle(el).opacity), '1')
    assert.ok(await dialog.evaluate(el => {
      const mode = el.querySelector('.create-agents').getBoundingClientRect()
      const refresh = el.querySelector('.create-accounts .create-label button').getBoundingClientRect()
      return refresh.top >= mode.bottom + 4
    }))
    await dialog.getByLabel('Search recent sessions').fill('earlier')
    assert.equal(await dialog.getByText('Another conversation').count(), 0)
    const resume = button(dialog, 'Resume in new pane')
    assert.ok(await resume.isDisabled())
    await dialog.getByText(label, { exact: false }).tap()
    const pending = delay(f, 'session.split')
    await resume.tap()
    const q = await pending()
    assert.deepEqual(q, { id: q.id, op: 'session.split', workspaceId: 'server', paneId: 'api',
      generation: 'api1', account, agent, recentId: 'chosen' })
    assert.equal(requests(f, 'session.create').length, 0)
    f.content = (watch, data) => {
      assert.equal(watch.workspaceId + '/' + watch.paneId, 'server/new')
      return { ...data, ...history('Resumed chat', 'preview') }
    }
    await f.push({ id: q.id, created: { workspaceId: 'server', paneId: 'new' } })
    snapshot.workspaces[1].panes.push({ ...freshPane('new', agent), history: true })
    await f.push(snapshot)
    await dialog.waitFor({ state: 'hidden' })
    await page.getByText('Resumed chat').waitFor()
  }, { snapshot: launchInventory() })
}

mobile('new session uses the full workspace, skips parked panes and opens exactly the acknowledged pane', async (f) => {
  const { page, snapshot } = f
  const server = snapshot.workspaces[1]
  server.panes.unshift({ ...freshPane('parked', 'codex'), number: null })
  await f.push(snapshot)
  await page.getByRole('searchbox').fill('Build')
  const plus = button(page, 'New session in Server')
  await plus.tap()
  const dialog = page.getByRole('dialog', { name: 'New session' })
  assert.equal(await dialog.getByLabel('Workspace', { exact: true }).inputValue(), 'server')
  assert.equal(await button(dialog, 'Workspace setting').getAttribute('aria-pressed'), 'true')
  await button(dialog, 'Personal').tap()
  await button(dialog, 'Claude Code').tap()
  assert.equal(await button(dialog, 'Personal').count(), 0)
  assert.equal(await button(dialog, 'Workspace setting').getAttribute('aria-pressed'), 'true')
  await button(dialog, 'Team').tap()
  const pending = delay(f, 'session.create')
  await button(dialog, 'Start session').tap()
  const q = await pending()
  assert.deepEqual(q, {
    id: q.id, op: 'session.create', workspaceId: 'server', paneId: 'api', generation: 'api1',
    agent: 'claude-code', account: 'a1',
  })
  await f.push({ id: q.id, created: { workspaceId: 'server', paneId: 'new' } })
  await dialog.getByText(/Opening session/).waitFor()
  // Same name and agent in both workspaces, including a different pane with the same id.
  snapshot.workspaces[0].panes.push(freshPane('new', q.agent))
  server.panes.push(freshPane('other-new', q.agent))
  snapshot.workspaces[0].name = 'Renamed client'
  await f.push(snapshot)
  await dialog.getByText('Renamed client').waitFor({ state: 'attached' })
  server.panes.unshift(freshPane('new', q.agent))
  await f.push(snapshot)
  await pendingChat(f, 'new')
  await button(page, 'Show session controls').click()
  assert.equal(await page.locator('header .title small').innerText(), 'Server')
  assert.deepEqual(requests(f, 'watch').filter((q) => q.paneId).map((q) =>
    [q.workspaceId, q.paneId, q.generation, q.text]), [['server', 'new', 'start-new', 'live']])
  await page.getByLabel('Message claude-code').waitFor()
  await button(page, 'Hide session controls').tap()
  await back(page)
  assert.equal(await page.getByRole('searchbox').inputValue(), '')
  await group(page, 'Server').getByText('Fresh pane', { exact: true }).first().waitFor()
}, { snapshot: launchInventory() })

mobile('new workspace requires an open source and accepts inventory before the response', async (f) => {
  const { page, snapshot } = f
  await page.setViewportSize({ width: 380, height: 740 })
  await button(page, 'Saved').tap()
  await button(page, 'New workspace').tap()
  const dialog = page.getByRole('dialog', { name: 'New workspace' })
  const source = dialog.getByLabel('Source workspace')
  assert.equal(await source.inputValue(), '')
  assert.equal(await source.locator('option[value="archive"]').count(), 0)
  assert.ok(await button(dialog, 'Choose a workspace').isEnabled())
  assert.equal(await button(dialog, 'Create workspace').count(), 0)
  await source.selectOption({ label: 'Server' })
  const name = dialog.getByLabel('Workspace name')
  await name.fill('C:\\private')
  await disabled(dialog, 'Create workspace')
  await name.fill('  New project  ')
  await button(dialog, 'Claude Code').tap()
  assert.equal(await button(dialog, 'Default').getAttribute('aria-pressed'), 'true')
  assert.equal(await button(dialog, 'Workspace setting').count(), 0)
  const pending = delay(f, 'workspace.create')
  await button(dialog, 'Create workspace').tap()
  const q = await pending()
  assert.deepEqual(q, {
    id: q.id, op: 'workspace.create', workspaceId: 'server', agent: 'claude-code', account: 'a0', text: 'New project',
  })
  snapshot.workspaces.push({
    id: 'fresh', name: 'New project', saved: false, panes: [freshPane('first', q.agent)],
  })
  await f.push(snapshot)
  await dialog.locator('option[value="fresh"]').waitFor({ state: 'attached' })
  await f.push({ id: q.id, created: { workspaceId: 'fresh', paneId: 'first' } })
  await pendingChat(f, 'first')
  await button(page, 'Show session controls').click()
  assert.equal(await page.locator('header .title small').innerText(), 'New project')
  assert.equal(requests(f, 'watch').at(-1).workspaceId, 'fresh')
  await back(page)
  assert.equal(await button(page, 'Open').getAttribute('aria-pressed'), 'true')
}, { snapshot: launchInventory() })

mobile('new session from chat preserves drafts and ignores a late reply after dismissal', async (f) => {
  const { page, snapshot } = f
  await chat(page)
  await page.getByLabel('Message codex').fill('Keep this draft')
  await button(page, 'Show session controls').tap()
  await button(page, 'New session').tap()
  const dialog = page.getByRole('dialog')
  const pending = delay(f, 'session.create')
  await button(dialog, 'Start session').tap()
  const q = await pending()
  assert.deepEqual(q, {
    id: q.id, op: 'session.create', workspaceId: 'w', paneId: 'p', generation: 'g1', agent: 'codex', account: 'workspace',
  })
  await button(dialog, 'Close').tap()
  await back(page)
  await duplicatePane(page, 'Server').tap()
  await page.getByLabel('Message claude-code').waitFor()
  await button(page, 'Show session controls').click()
  snapshot.workspaces[0].panes.push(freshPane('delayed', 'codex'))
  await f.push({ id: q.id, created: { workspaceId: 'w', paneId: 'delayed' } })
  snapshot.workspaces[1].name = 'Renamed server'
  await f.push(snapshot)
  await page.getByRole('dialog', { name: 'Session actions' }).getByText('Renamed server', { exact: true }).waitFor()
  assert.equal(requests(f, 'watch').at(-1).paneId, 'api')
  await back(page)
  await chat(page)
  await button(page, 'Show session controls').click()
  assert.equal(await page.getByLabel('Message codex').inputValue(), 'Keep this draft')
  await button(page, 'New session').tap()
  await button(dialog, 'New workspace').tap()
  assert.equal(await dialog.getByLabel('Source workspace').inputValue(), 'w')
  assert.equal(await button(dialog, 'Default').getAttribute('aria-pressed'), 'true')
  await button(dialog, 'Cancel').tap()
  assert.equal(await page.getByLabel('Message codex').inputValue(), 'Keep this draft')
}, { snapshot: launchInventory() })

for (const [reason, created, waitForInventory] of [
  ['an existing pane', { workspaceId: 'w', paneId: 'other' }],
  ['the wrong workspace', { workspaceId: 'server', paneId: 'other-new' }],
  ['no destination on a launch-aware PC', undefined],
  ['a missing pane until timeout', { workspaceId: 'w', paneId: 'missing' }, true],
]) {
  mobile('new session keeps the chat and draft when the PC reports ' + reason, async (f) => {
    const { page } = f
    await chat(page)
    if (waitForInventory) await page.clock.install()
    const composer = page.getByLabel('Message codex')
    await composer.fill('Still editing')
    const before = f.requests.length
    f.respond = () => ({ created })
    await button(page, 'Show session controls').tap()
    await button(page, 'New session').tap()
    const dialog = page.getByRole('dialog')
    await button(dialog, 'Start session').tap()
    if (created?.workspaceId === 'server') {
      f.snapshot.workspaces[1].panes.push(freshPane(created.paneId, 'codex'))
      await f.push(f.snapshot)
    }
    if (waitForInventory) {
      await dialog.getByText(/Opening session/).waitFor()
      await page.clock.fastForward(11000)
    }
    await page.getByRole('status').filter({ hasText: /Check Workspaces/ }).waitFor()
    assert.equal(await dialog.count(), 0)
    assert.equal(await composer.inputValue(), 'Still editing')
    assert.ok(await page.getByText('All tests passed.').isVisible())
    assert.deepEqual(f.requests.slice(before).map((q) => q.op), ['session.create'])
  }, { snapshot: launchInventory() })
}

mobile('new session reselects the workspace account and abandons navigation when its source changes', async (f) => {
  const { page, snapshot } = f
  await button(page, 'New session in Client').tap()
  const dialog = page.getByRole('dialog')
  await button(dialog, 'Personal').tap()
  await button(dialog, 'Workspace setting').tap()
  const pending = delay(f, 'session.create')
  await button(dialog, 'Start session').tap()
  const q = await pending()
  assert.equal(q.account, 'workspace')
  await f.push({ id: q.id, created: { workspaceId: 'w', paneId: 'late' } })
  await dialog.getByText(/Opening session/).waitFor()
  const client = snapshot.workspaces[0]
  client.panes[0].generation = 'replacement'
  client.panes.push(freshPane('late', q.agent))
  await f.push(snapshot)
  await page.getByText(/Workspace changed/).waitFor()
  await group(page, 'Client').getByText('Fresh pane').waitFor()
  assert.equal(await dialog.count(), 0)
  assert.equal(requests(f, 'watch').filter((q) => q.paneId).length, 0)
}, { snapshot: launchInventory() })

mobile('new session guards partial, parked, empty and saved-only workspaces', async (f) => {
  const { page, snapshot } = f
  const [client, server, saved] = snapshot.workspaces
  snapshot.note = 'Some workspaces are too large to show. Check your PC.'
  snapshot.workspaces = [client, saved]
  await f.push(snapshot)
  await page.getByText(snapshot.note).waitFor()
  const dialog = page.getByRole('dialog')
  await button(page, 'New session').tap()
  const picker = dialog.getByLabel('Workspace', { exact: true })
  assert.equal(await picker.inputValue(), '')
  // The footer leads back to the required field after scrolling to the accounts.
  assert.equal(await button(dialog, 'Start session').count(), 0)
  const size = page.viewportSize()
  await page.setViewportSize({ width: 390, height: 420 })
  // The dialog follows the visual viewport a moment after the resize.
  await page.waitForFunction(() => {
    const area = document.querySelector('.create-fields')
    area.scrollTop = area.scrollHeight
    return area.querySelector('select').getBoundingClientRect().bottom < area.getBoundingClientRect().top
  })
  const inView = () => picker.evaluate((el) => {
    const field = el.getBoundingClientRect(), area = el.closest('.create-fields').getBoundingClientRect()
    return field.top >= area.top && field.bottom <= area.bottom
  })
  // A browser may refuse to open the picker. The field must still be reachable.
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.evaluate(() => {
    window.pickerCalls = 0
    HTMLSelectElement.prototype.showPicker = () => { window.pickerCalls++; throw new Error('refused') }
  })
  await button(dialog, 'Choose a workspace').tap()
  assert.ok(await inView())
  assert.equal(await page.evaluate(() => window.pickerCalls), 1)
  assert.deepEqual(errors, [])
  assert.ok(await picker.evaluate((el) => el === document.activeElement))
  await picker.selectOption('w')
  assert.ok(await button(dialog, 'Start session').isEnabled())
  await page.setViewportSize(size)
  await button(dialog, 'Cancel').tap()
  delete snapshot.note
  client.panes.forEach((p) => { p.number = null })
  server.panes = []
  snapshot.workspaces = [client, server, saved]
  await f.push(snapshot)
  await page.getByText('No panes in this workspace.').waitFor()
  await disabled(page, 'New session in Client', 'New session in Server')
  await button(page, 'New session').tap()
  await dialog.getByLabel('Workspace', { exact: true }).selectOption('w')
  await dialog.getByText(/Open or unpark a pane/).waitFor()
  await disabled(dialog, 'Start session')
  await button(dialog, 'Cancel').tap()
  await button(page, 'New workspace').tap()
  await dialog.getByLabel('Source workspace').selectOption('server')
  assert.ok(await button(dialog, 'Create workspace').isEnabled())
  await button(dialog, 'Cancel').tap()
  snapshot.workspaces = [saved]
  await f.push(snapshot)
  await button(page, 'Archive').waitFor()
  assert.equal(await page.getByRole('button', { name: /^New session in / }).count(), 0)
  await disabled(page, 'New session', 'New workspace')
  assert.ok(await button(page, 'Restore workspace').isEnabled())
  assert.ok(f.requests.every((q) => q.op === 'watch'))
}, { snapshot: launchInventory() })

mobile('new session handles unavailable choices, revocation and failure without resending', async (f) => {
  const { page, snapshot } = f
  const open = button(page, 'New session')
  const dialog = page.getByRole('dialog')
  await open.tap()
  const source = dialog.getByLabel('Workspace', { exact: true })
  assert.equal(await source.inputValue(), '')
  await source.selectOption('server')
  await button(dialog, 'Personal').tap()
  snapshot.launch[0].accounts.pop()
  await f.push(snapshot)
  await page.getByText(/Accounts changed/).waitFor()
  assert.equal(await dialog.count(), 0)
  await open.tap()
  await source.selectOption('server')
  f.respond = () => ({ error: 'Action unavailable. Check your PC.' })
  await button(dialog, 'Start session').tap()
  await dialog.getByRole('alert').filter({ hasText: /Action unavailable/ }).waitFor()
  await button(dialog, 'Cancel').tap()
  snapshot.launch = []
  snapshot.workspaces[0].name = 'Updated'
  await f.push(snapshot)
  await button(page, 'Updated').waitFor()
  await open.tap()
  await dialog.getByText(/No agents available/).waitFor()
  await disabled(dialog, 'Start session')
  f.disconnect()
  await page.getByText(/Connecting to PC/).waitFor()
  assert.equal(await dialog.count(), 0)
  assert.equal(requests(f, 'session.create').length, 1)
}, { snapshot: launchInventory() })

mobile('generation change isolates drafts and late send acknowledgements', async (f) => {
  const { page } = f
  const gate = Promise.withResolvers()
  f.beforeWatch = () => gate.promise
  await page.getByText('Other pane').click()
  await page.locator('textarea').fill('New pane draft')
  f.snapshot.workspaces[0].panes[0].name = 'Launched'
  gate.resolve()
  await page.getByText('Launched', { exact: true }).waitFor()
  assert.equal(await page.locator('textarea').inputValue(), 'New pane draft')
  f.snapshot = inventory('g3')
  f.content = (q, data) => q.generation === 'g3' ? {
    id: 'content', target: data.target, generation: q.generation, error: 'Cannot read conversation',
  } : data
  f.disconnect()
  await page.getByText(/Connecting to PC/).waitFor()
  await back(page)
  await page.getByText('Other pane').click({ timeout: 15000 })
  await page.getByText('Cannot read conversation').waitFor({ timeout: 10000 })
  const composer = page.getByLabel('Message codex')
  assert.equal(await composer.inputValue(), '')
  await page.getByText('Previous draft').click()
  assert.equal(await page.getByLabel('Previous message').inputValue(), 'New pane draft')
  await page.getByText('Discard previous message').click()
  const discard = confirmation(page, 'Discard previous message?')
  await button(discard, 'Cancel').tap()
  assert.equal(await page.getByLabel('Previous message').inputValue(), 'New pane draft')
  await page.getByText('Discard previous message').click()
  await button(discard, 'Discard').tap()
  assert.equal(await page.getByLabel('Previous message').count(), 0)
  const pending = delay(f, 'prompt.send')
  await composer.fill('First message')
  await button(page, 'Send').click()
  const sent = await pending()
  assert.equal(sent.generation, 'g3')
  f.snapshot = inventory('g4')
  f.snapshot.workspaces[0].panes[0].history = true
  await f.push(f.snapshot)
  await page.getByText('Delivery unconfirmed').click()
  assert.equal(await page.getByLabel('Previous message').inputValue(), 'First message')
  assert.equal(await composer.inputValue(), '')
  await f.push({ id: sent.id })
  await page.getByText('Sent to previous session').waitFor()
  assert.equal(await composer.inputValue(), '')
  assert.equal(requests(f, 'prompt.send').length, 1)
})

async function setupPage(f) {
  const { page } = f
  const setup = await f.scanSetup()
  await button(page, 'Register this PC').waitFor()
  assert.deepEqual(await page.locator('.enrollment button').allTextContents(), ['Cancel', 'Register this PC'])
  assert.equal(setup.logins, 1)
  assert.equal(setup.posts, 0)
  assert.equal(setup.exposed, false)
  assert.equal(f.connections, 1) // Only the original PC before the scan.
  assert.ok(await page.evaluate(() => {
    const raw = sessionStorage.getItem('setup')
    if (!raw || !/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(raw)) return false
    const [handle, secret] = raw.split('.')
    return !location.hash && !location.search && !sessionStorage.getItem('pair') &&
      [handle, secret].every((part) => !document.body.innerText.includes(part) &&
        !Object.values(localStorage).some((value) => value.includes(part)))
  }))
  return setup
}

async function noInvitation(page) {
  assert.ok(await page.evaluate(() => !location.hash &&
    ['setup', 'enroll', 'pair', 'invitationExpires'].every((name) => sessionStorage.getItem(name) === null)))
}

async function requestApproval(f) {
  const { page } = f
  const setup = await setupPage(f)
  await button(page, 'Register this PC').tap()
  await page.getByRole('heading', { name: 'Waiting for your PC' }).waitFor()
  await page.getByText(/cancel and get a new QR code/).waitFor()
  assert.ok(await setup.offline, 'The remembered PC should still be online')
  assert.equal(f.connections, 1)
  assert.equal(setup.posts, 1)
  await setup.online()
  const { number, approve } = await setup.approval.promise
  const notice = page.getByRole('status').filter({ hasText: /Pairing code/ })
  await notice.waitFor()
  assert.ok((await notice.innerText()).includes(number), 'Pairing number must match the new PC')
  assert.equal(f.connections, 2)
  assert.equal(await setup.selected(), false)
  assert.equal(await page.getByRole('heading', { name: 'Workspaces' }).count(), 0)
  assert.equal(await page.locator('button.row').count(), 0)
  assert.equal(setup.requests.length, 0)
  return { setup, approve }
}

mobile('one scan survives sign-in and pairs only the registered PC after its approval', async (f) => {
  const { page } = f
  const { setup, approve } = await requestApproval(f)
  await approve()
  const workspace = page.getByRole('heading', { name: 'Scanned PC workspace' })
  await workspace.waitFor()
  await noInvitation(page)
  assert.ok(await setup.selected())
  // Reload makes the browser retrieve the rotated key from IndexedDB.
  await page.reload()
  await workspace.waitFor()
  assert.equal(f.connections, 3)
  assert.equal(setup.logins, 1)
  assert.equal(setup.posts, 1)
  assert.equal(setup.exposed, false)
  assert.deepEqual(setup.requests.map((q) => q.op), ['watch', 'watch'])
})

mobile('desktop rejection consumes the setup invitation without exposing workspace data', async (f) => {
  const { setup } = await requestApproval(f)
  f.disconnect()
  await f.page.getByRole('alert').filter({ hasText: /Pairing stopped/ }).waitFor()
  await noInvitation(f.page)
  assert.equal(await setup.selected(), false)
  assert.equal(setup.requests.length, 0)
  assert.equal(f.connections, 2)
})

async function checkInterruptedSetup(f, setup, connections) {
  const { page } = f
  await noInvitation(page)
  // The recovery message must not itself consume the protection against a second reload.
  for (let reload = 0; reload < 2; reload++) {
    await page.reload()
    await page.getByRole('alert').filter({ hasText: /Setup interrupted/ }).waitFor()
    await button(page, 'Connect').first().waitFor()
    await noInvitation(page)
    assert.equal(await button(page, 'Register this PC').count(), 0)
    assert.equal(await setup.selected(), false)
    assert.equal(f.connections, connections)
    assert.equal(setup.posts, 1)
    assert.equal(setup.requests.length, 0)
    assert.equal(setup.exposed, false)
  }
}

mobile('reloading during registration cannot auto-connect the previously remembered PC', async (f) => {
  const { page } = f
  const setup = await setupPage(f)
  await page.evaluate(() => {
    const fetch = window.fetch
    window.fetch = async (...args) => {
      const response = await fetch(...args)
      // The gateway committed the POST, but the client has not seen its answer.
      if (args[0] === '/api/enroll' && response.ok) {
        window.registrationPaused = true
        return new Promise(() => {})
      }
      return response
    }
  })
  await button(page, 'Register this PC').tap()
  await page.waitForFunction(() => window.registrationPaused)
  await checkInterruptedSetup(f, setup, 1)
  // Explicitly choosing the original online PC restores normal autoconnect.
  await button(page.locator('.device').filter({ hasText: 'Online' }), 'Connect').click()
  await page.getByText('Remote access', { exact: true }).waitFor()
  await page.reload()
  await page.getByText('Remote access', { exact: true }).waitFor()
  assert.equal(f.connections, 3)
  assert.equal(setup.posts, 1)
})

mobile('reloading while saving an approved key never replays the QR or falls back to another PC', async (f) => {
  const { page } = f
  const { setup, approve } = await requestApproval(f)
  await page.evaluate(() => {
    // Hold the opening transaction before the replacement key can be written.
    IDBFactory.prototype.open = () => {
      window.keySavePaused = true
      return new EventTarget()
    }
  })
  await approve()
  await page.waitForFunction(() => window.keySavePaused)
  await checkInterruptedSetup(f, setup, 2)
})

mobile('device capacity gives recovery instructions and clears the invitation', async f => {
  const { page } = f
  await setupPage(f)
  await page.route('**/api/enroll', route => route.fulfill({ status: 409 }))
  await button(page, 'Register this PC').click()
  await page.getByText(/20 PCs.*Manage access → Revoke PC/).waitFor()
  await noInvitation(page)
})

mobile('logout on Home also signs out an idle Home tab', async ({ page }) => {
  const other = await page.context().newPage()
  const origin = new URL(page.url()).origin
  for (const tab of [page, other]) {
    await tab.route('**/api/devices', route => route.fulfill({ json: [] }))
    await tab.route('**/signed-out.html', route => route.fulfill({ body: 'Signed out' }))
    await tab.goto(origin)
    await tab.locator('.empty-devices').getByText(/Settings → Remote control.*scan the QR code/).waitFor()
  }
  await page.route('**/api/logout', route => route.fulfill({ json: {} }))
  await button(page, 'Sign out').click()
  const dialog = page.getByRole('dialog', { name: 'Sign out of Remote?' })
  await dialog.getByText(/Copy any unsent drafts/).waitFor()
  await button(dialog, 'Cancel').click()
  await other.locator('.empty-devices').waitFor()
  await button(page, 'Sign out').click()
  await button(dialog, 'Sign out').click()
  await Promise.all([page, other].map(tab => tab.waitForURL('**/signed-out.html')))
})

mobile('cancelling an in-flight registration ignores a late successful reply', async (f) => {
  const { page } = f
  const setup = await setupPage(f)
  const gate = Promise.withResolvers()
  await page.route('**/api/enroll', async (route) => {
    await gate.promise
    await route.fallback()
  })
  const reply = page.waitForResponse('**/api/enroll')
  try {
    await button(page, 'Register this PC').click()
    await disabled(page, 'Register this PC')
    await button(page, 'Cancel').click()
    await noInvitation(page)
  } finally {
    gate.resolve()
  }
  assert.equal((await reply).status(), 200)
  await setup.online()
  // Wait for a full device poll after registration; the original row alone
  // can already be visible before a stale callback would try to pair.
  await page.getByText('Online', { exact: true }).nth(1).waitFor()
  await noInvitation(page)
  assert.equal(setup.posts, 1)
  assert.equal(f.connections, 1)
  assert.equal(await setup.selected(), false)
})

mobile('expired setup offers a fresh scan without registration or fallback', async (f) => {
  await f.page.clock.install()
  const setup = await setupPage(f)
  await f.page.clock.fastForward(181000)
  await f.page.getByRole('alert').filter({ hasText: /expired or invalid/ }).waitFor()
  await noInvitation(f.page)
  assert.equal(setup.posts, 0)
  assert.equal(f.connections, 1)
})

mobile('a malformed scan in the same tab cannot reuse the previous setup credentials', async (f) => {
  const setup = await setupPage(f)
  await f.page.evaluate(() => { location.hash = 'setup=invalid' })
  await f.page.getByRole('alert').filter({ hasText: /expired or invalid/ }).waitFor()
  await noInvitation(f.page)
  assert.equal(await button(f.page, 'Register this PC').count(), 0)
  assert.equal(setup.posts, 0)
  assert.equal(f.connections, 1)
})

mobile('a refused setup secret cannot start sign-in or expose the original link', async (f) => {
  await f.page.addInitScript(() => {
    const set = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key === 'setup') throw new DOMException('Denied')
      return set.call(this, key, value)
    }
  })
  const setup = await f.scanSetup()
  await f.page.getByText(/Enable site storage/).waitFor()
  await noInvitation(f.page)
  assert.equal(setup.logins, 0)
  assert.equal(setup.posts, 0)
  assert.equal(setup.exposed, false)
  assert.equal(f.connections, 1)
})

mobile('cancelling failed pairing preserves the previously saved key', async (f) => {
  const { page } = f
  await page.goto('about:blank')
  f.rejectPair = true
  await f.retryPair()
  await page.getByText(/Pairing interrupted/).waitFor()
  await page.getByText('Cancel pairing').click()
  assert.equal(await page.evaluate(() => sessionStorage.hasOwnProperty('pair')), false)
  f.rejectPair = false
  await page.getByText('Connect', { exact: true }).click()
  await page.getByText('Remote access', { exact: true }).click()
  await button(page, 'Show session controls').click()
  await page.getByText('Live output', { exact: true }).click()
  await page.getByText('12 passed').waitFor()
})

async function disabled(page, ...names) {
  for (const name of names) {
    const sheet = ['Close pane', 'Back to workspaces'].includes(name)
    if (sheet) await button(page, 'Show session controls').tap()
    assert.ok(await button(page, name).isDisabled(), name)
    if (sheet) await button(page, 'Hide session controls').tap()
  }
}

async function noSendControls(page) {
  for (const name of ['Send', 'Interrupt agent']) assert.equal(await button(page, name).count(), 0)
}

async function updatePane(f, change) {
  f.snapshot = inventory()
  Object.assign(f.snapshot.workspaces[0].panes[1], change)
  await f.push(f.snapshot)
}

mobile('a working pane keeps the focused draft and accepts steering without interrupting', async (f) => {
  const { page } = f
  await page.setViewportSize({ width: 320, height: 480 })
  await chat(page)
  const composer = page.getByLabel('Message codex')
  await composer.fill('Check tests')
  await composer.evaluate((el) => el.setSelectionRange(2, 5))
  for (const status of ['working', 'idle', 'working']) {
    await updatePane(f, { status, action: status === 'working' ? 'first' : undefined })
    await page.locator('.session-bar [data-state="' + status + '"]').waitFor()
    assert.deepEqual(await composer.evaluate((el) =>
      [document.activeElement === el, el.value, el.selectionStart, el.selectionEnd]), [true, 'Check tests', 2, 5])
  }
  for (const name of ['Interrupt agent', 'Send']) {
    const box = await button(page, name).boundingBox()
    assert.ok(box.width >= 44 && box.height >= 44 && box.x >= 0 && box.x + box.width <= 320)
  }
  await button(page, 'Send').tap()
  await page.waitForFunction(() => document.querySelector('textarea')?.value === '')
  await updatePane(f, { status: 'working', action: 'second', name: 'Updated task' })
  await page.getByText('Updated task', { exact: true }).waitFor()
  await composer.fill('Then check logs')
  await button(page, 'Send').tap()
  await page.waitForFunction(() => document.querySelector('textarea')?.value === '')
  assert.deepEqual(f.requests.filter((q) => q.op !== 'watch').map((q) =>
    [q.op, q.workspaceId, q.paneId, q.generation, q.action, q.text]), [
    ['prompt.send', 'w', 'p', 'g1', 'first', 'Check tests'],
    ['prompt.send', 'w', 'p', 'g1', 'second', 'Then check logs'],
  ])
})

mobile('unknown status suspends input without discarding the draft', async (f) => {
  const { page } = f
  await chat(page)
  const composer = page.getByLabel('Message codex')
  await composer.fill('Hold this')
  await updatePane(f, { status: 'unknown' })
  await page.locator('.session-bar [data-state="unknown"]').waitFor()
  // Still readable and editable, with the reason why it cannot go out.
  assert.equal(await composer.inputValue(), 'Hold this')
  assert.ok(await button(page, 'Send').isDisabled())
  await page.getByText('No agent status yet. Check Live output.').waitFor()
  await updatePane(f, { status: 'unknown', phase: 'starting' })
  await page.getByText('The agent is starting. You can write, but not send yet.').waitFor()
  await updatePane(f, { status: 'unknown', phase: 'exited' })
  await page.getByText('The agent has exited. Start a new session to go on.').waitFor()
  assert.equal(await button(page, 'Confirm highlighted answer').count(), 0)
  await updatePane(f, { status: 'idle', phase: undefined })
  assert.equal(await composer.inputValue(), 'Hold this')
  await button(page, 'Send').and(page.locator(':enabled')).waitFor()
  assert.ok(f.requests.every((q) => q.op === 'watch'))
})

mobile('only the latest action token is sent and pending actions lock chat controls', async (f) => {
  const { page } = f
  await chat(page)
  await button(page, 'Show session controls').click()
  await button(page, 'Live output').click()
  await page.getByText('12 passed').waitFor()
  const answer = page.getByRole('button', { name: 'Confirm highlighted answer' })
  const prompt = confirmation(page, 'Submit highlighted answer?')
  await updatePane(f, { status: 'blocked', question: 'Run checks?', action: 'question-1' })
  await page.getByText('Run checks?', { exact: true }).waitFor()
  assert.ok(await page.getByLabel('Message codex').isEditable())
  await disabled(page, 'Send')
  assert.equal(await button(page, 'Interrupt agent').count(), 0)
  const pendingAnswer = delay(f, 'agent.answer')
  await answer.click()
  await button(prompt, 'Cancel').tap()
  await answer.click()
  await prompt.waitFor()
  await updatePane(f, { status: 'blocked', question: 'Save changes?', action: 'question-2' })
  await prompt.waitFor({ state: 'detached' })
  await page.getByText('Save changes?', { exact: true }).waitFor()
  await answer.click()
  await button(prompt, 'Submit answer').tap()
  const answered = await pendingAnswer()
  await disabled(page, 'Confirm highlighted answer', 'Close pane')
  await f.push({ id: answered.id, note: 'Action received 1' })
  await page.getByText('Action received 1').waitFor()

  await updatePane(f, { status: 'working', action: 'task-1' })
  const interrupt = page.getByRole('button', { name: 'Interrupt agent' })
  await interrupt.waitFor()
  await updatePane(f, { status: 'working', action: 'task-2', name: 'Next task' })
  await page.getByText('Next task', { exact: true }).waitFor()
  const pendingInterrupt = delay(f, 'agent.interrupt')
  await interrupt.click()
  await button(confirmation(page, 'Interrupt agent?'), 'Interrupt').tap()
  const interrupted = await pendingInterrupt()
  await disabled(page, 'Interrupt agent', 'Close pane')
  await f.push({ id: interrupted.id, note: 'Action received 2' })
  const actions = f.requests.filter((q) => q.op.startsWith('agent.'))
    .map((q) => [q.op, q.paneId, q.generation, q.action, q.text])
  await page.getByText('Action received 2').waitFor()
  assert.deepEqual(actions, [
    ['agent.answer', 'p', 'g1', 'question-2', 'Save changes?'],
    ['agent.interrupt', 'p', 'g1', 'task-2', undefined],
  ])
  assert.equal(requests(f, 'prompt.send').length, 0)
})

mobile('saved history is read-only and restore targets the saved workspace', async (f) => {
  const { page } = f
  await disabled(page, 'Open')
  assert.equal(await button(page, 'Saved').getAttribute('aria-pressed'), 'true')
  assert.equal(await recentButton(page).count(), 0)
  await chat(page)
  await button(page, 'Resume on PC').tap()
  await button(confirmation(page, 'Resume session?'), 'Cancel').tap()
  await button(page, 'Show session controls').click()
  assert.equal(await page.locator('textarea').count(), 0)
  for (const name of ['Live output', 'Close pane', 'Send'])
    assert.equal(await button(page, name).count(), 0)
  await button(page, 'Resume').waitFor()
  await back(page)
  await page.getByText('Other pane').click()
  await page.getByText('Restore this workspace to view its live panes.').waitFor()
  await button(page, 'Show session controls').click()
  assert.equal(await button(page, 'Resume').count(), 0)
  await back(page)
  const pending = delay(f, 'workspace.restore')
  await button(page, 'Restore workspace').click()
  await button(confirmation(page, 'Restore workspace?'), 'Restore workspace').tap()
  const restore = await pending()
  assert.equal(restore.workspaceId, 'w')
  await disabled(page, 'Restore workspace')
  await f.push({ id: restore.id, note: 'Restored' })
  await page.getByText('Restored').waitFor()
}, { snapshot: inventory('g2', true) })

mobile('workspace rename, create and confirmed close carry the selected workspace', async (f) => {
  const { page } = f
  await actions(page).click()
  const pending = delay(f, 'workspace.rename')
  page.once('dialog', (d) => d.accept('Renamed project'))
  await button(page, 'Rename').click()
  const rename = await pending()
  assert.equal(rename.text, 'Renamed project')
  await disabled(page, 'New session', 'New workspace', 'Rename', 'Close workspace')
  await f.push({ id: rename.id, note: 'Rename received' })
  await page.getByText('Rename received').waitFor()
  f.respond = (q) => ({ note: q.op + ' received' })
  await button(page, 'New workspace').click()
  const dialog = page.getByRole('dialog')
  assert.equal(await dialog.getByRole('textbox').count(), 0)
  await button(dialog, 'Claude Code').click()
  await button(dialog, 'Create workspace').click()
  await page.getByText('workspace.create received').waitFor()
  const [request] = requests(f, 'workspace.create')
  assert.equal(request.agent, 'claude-code')
  assert.deepEqual(Object.keys(request).sort(), ['agent', 'id', 'op', 'workspaceId'])
  await button(page, 'Close workspace').click()
  const prompt = confirmation(page, 'Close workspace?')
  await button(prompt, 'Cancel').tap()
  await button(page, 'Close workspace').click()
  await button(prompt, 'Close workspace').tap()
  await page.getByText('workspace.close received').waitFor()
  const workspace = f.snapshot.workspaces[0]
  assert.deepEqual(JSON.parse(requests(f, 'workspace.close')[0].generation),
    ['w', workspace.name, [['other', 'g2', null], ['p', 'g1', null]]])
  assert.deepEqual(f.requests.filter((q) => q.op !== 'watch').map((q) => [q.op, q.workspaceId]), [
    ['workspace.rename', 'w'], ['workspace.create', 'w'], ['workspace.close', 'w'],
  ])
})

mobile('denied web storage cannot strand a pairing fragment in the address bar', async (f) => {
  const { page } = f
  await page.goto('about:blank')
  await page.addInitScript(() => {
    Object.defineProperty(window, 'sessionStorage', { get() { throw new DOMException('Denied') } })
  })
  await f.retryPair()
  await page.getByText(/Enable site storage/).waitFor()
  assert.equal(await page.evaluate(() => location.hash.length), 0)
})

mobile('unreadable browser key keeps the draft and never sends', async (f) => {
  const { page } = f
  await chat(page)
  await page.getByLabel('Message codex').fill('Keep this text')
  const watches = requests(f, 'watch').length
  await page.evaluate(() => {
    IDBObjectStore.prototype.get = () => { throw new DOMException('Denied') }
  })
  f.disconnect()
  await page.getByText(/Enable site storage/).waitFor()
  assert.equal(await page.getByLabel('Unsent draft').inputValue(), 'Keep this text')
  assert.equal(await page.getByText(/pair again/).count(), 0)
  assert.equal(requests(f, 'watch').length, watches)
  assert.equal(requests(f, 'prompt.send').length, 0)
})

mobile('missing browser key asks for a new pairing', async (f) => {
  const { page } = f
  await chat(page)
  await page.evaluate(() => new Promise((resolve, reject) => {
    const db = indexedDB.open('remote-v1', 1)
    db.onerror = reject
    db.onsuccess = () => {
      const tx = db.result.transaction('phones', 'readwrite')
      tx.objectStore('phones').clear()
      tx.oncomplete = () => { db.result.close(); resolve() }
    }
  }))
  f.disconnect()
  await page.getByText(/On your PC, open Settings → Remote control\. Revoke this phone, then pair again\./).waitFor()
})

mobile('storage that refuses writes does not end a paired connection', async (f) => {
  const { page } = f
  await chat(page)
  await page.getByLabel('Message codex').fill('Keep this text')
  await page.evaluate(() => {
    IDBObjectStore.prototype.put = () => { throw new DOMException('Full') }
    Storage.prototype.setItem = () => { throw new DOMException('Full') }
  })
  f.disconnect()
  await page.getByText('All tests passed.').waitFor({ timeout: 8000 })
  assert.equal(await page.getByLabel('Message codex').inputValue(), 'Keep this text')
  assert.equal(f.connections, 2)
})

mobile('blocked sign-in offers a link and foregrounding resumes the original draft', async (f) => {
  const { page } = f
  await chat(page)
  await page.getByLabel('Message codex').fill('Still here')
  f.expired = true
  f.disconnect()
  await page.getByText(/Session expired/).waitFor()
  await page.evaluate(() => { window.open = () => null })
  await button(page, 'Sign in again').click()
  const link = page.getByRole('link', { name: 'Open sign-in in a new tab' })
  assert.equal(await link.getAttribute('href'), '/#reauth')
  f.expired = false
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await page.getByText('All tests passed.').waitFor({ timeout: 4000 })
  assert.equal(await page.getByLabel('Message codex').inputValue(), 'Still here')
  assert.equal(requests(f, 'prompt.send').length, 0)
})

mobile('visual keyboard keeps room for chat and mode switches retain focus', async ({ page }) => {
  await chat(page)
  await page.setViewportSize({ width: 320, height: 760 })
  await page.getByLabel('Message codex').focus()
  await page.evaluate(() => {
    Object.defineProperty(visualViewport, 'height', { value: 260 })
    visualViewport.dispatchEvent(new Event('resize'))
  })
  await page.locator('nav').waitFor({ state: 'hidden' })
  assert.ok(await page.locator('.thread').evaluate((el) => el.clientHeight >= 56))
  assert.ok(await page.getByLabel('Message codex').evaluate((el) => el.clientHeight >= 110))
  await page.getByLabel('Message codex').blur()
  await button(page, 'Show session controls').click()
  const live = button(page, 'Live output')
  await live.focus()
  await live.press('Enter')
  await page.getByText('12 passed').waitFor()
  assert.ok(await button(page, 'Show session controls').evaluate((el) => document.activeElement === el))
})

mobile('foreground status check detects expired access on an open connection', async (f) => {
  const { page } = f
  await chat(page)
  await page.getByLabel('Message codex').fill('Return to this draft')
  f.expired = true
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await page.getByText(/Session expired/).waitFor()
  assert.equal(await page.getByLabel('Unsent draft').inputValue(), 'Return to this draft')
  assert.equal(requests(f, 'prompt.send').length, 0)
})

mobile('first approval consumes the temporary QR even if saving the phone key fails', async (f) => {
  const { page } = f
  await page.getByText(/On your PC, open Settings → Remote control\. Revoke this phone, then pair again\./).waitFor()
  assert.equal(await page.evaluate(() => sessionStorage.getItem('pair') === null), true)
  assert.equal(await page.getByText(/Confirm pairing on your computer/).count(), 0)
  await page.clock.fastForward(6000)
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await page.reload()
  await page.getByText(/Setup interrupted.*use its QR code/).waitFor()
  assert.equal(f.connections, 1)
  assert.equal(f.requests.length, 0)
}, {
  beforePair: async (page) => {
    await page.clock.install()
    await page.addInitScript(() => {
      IDBObjectStore.prototype.put = () => { throw new DOMException('Denied') }
    })
  },
})

mobile('collapse all is scoped to the current workspace list and search', async (f) => {
  const { page } = f
  await page.setViewportSize({ width: 320, height: 640 })
  const collapse = button(page, 'Collapse all workspaces')
  const expand = button(page, 'Expand all workspaces')
  const search = page.getByRole('searchbox')
  await button(page, 'Server').tap()
  await collapse.tap()
  assert.equal(await page.locator('button.row').count(), 0)
  await group(page, 'Server').getByText('Needs input', { exact: true }).waitFor()
  await button(page, 'Saved').tap()
  assert.equal(await collapse.count() + await expand.count(), 0)
  await duplicatePane(page, 'Archive').waitFor()
  await button(page, 'Open').tap()
  await expand.tap()
  assert.equal(await page.locator('button.row').count(), 5)
  await button(page, 'Client').tap()
  await search.fill('other pane')
  assert.equal(await page.locator('button.row').count(), 2)
  await collapse.tap()
  assert.equal(await page.locator('button.row').count(), 0)
  await button(page, 'Clear search').tap()
  assert.equal(await button(page, 'Client').getAttribute('aria-expanded'), 'false')
  assert.equal(await button(page, 'Server').getAttribute('aria-expanded'), 'true')
  assert.equal(requests(f, 'watch').filter((q) => q.paneId).length, 0)
}, { snapshot: multiWorkspace() })

mobile('duplicate and automatic names keep their full pane positions through filtering', async (f) => {
  const { page } = f
  const server = group(page, 'Server')
  const panes = f.snapshot.workspaces[1].panes
  panes.forEach((pane, i) => { pane.number = i + 1 })
  panes.unshift(
    { id: 'parked', name: 'Other pane', agent: 'codex', history: false, generation: 'a1', status: 'idle', number: null },
    { id: 'hidden', name: 'Other pane', agent: 'codex', history: false, generation: 'a2', status: 'idle', number: null },
  )
  panes.push(
    { id: 'review', name: 'Other pane', agent: 'codex', history: false, generation: 'r1', status: 'idle', number: 4 },
    { id: 'next', name: 'codex · 921df353', agent: 'codex', history: false, generation: 'n1', status: 'idle', number: 5 },
  )
  await f.push(f.snapshot)
  await server.getByRole('button', { name: /Other pane.*Parked.*List item 1/ }).waitFor()
  await server.getByRole('button', { name: /Other pane.*Parked.*List item 2/ }).waitFor()
  await server.getByRole('button', { name: /Other pane.*Claude Code.*Pane 1/ }).waitFor()
  await server.getByRole('button', { name: /Console.*Terminal.*Read only/ }).waitFor()
  assert.equal(await server.getByText('Unknown', { exact: true }).count(), 0)
  assert.equal(await server.getByRole('button', { name: /Build.*Pane 2/ }).count(), 0)
  await page.getByRole('searchbox').fill('codex')
  await server.getByRole('button', { name: /921df353.*Pane 5/ }).waitFor()
  await server.getByRole('button', { name: /Other pane.*Codex.*Pane 4/ }).tap()
  await pendingChat(f, 'review')
  const watch = requests(f, 'watch').at(-1)
  assert.deepEqual([watch.workspaceId, watch.paneId, watch.generation], ['server', 'review', 'r1'])
}, { snapshot: multiWorkspace() })

mobile('older PCs and saved layouts disambiguate names with list positions instead of desktop numbers', async (f) => {
  const { page } = f
  for (const workspace of f.snapshot.workspaces.filter((w) => w.id !== 'w')) {
    workspace.panes.push({ ...workspace.panes[0], id: 'copy' })
  }
  await f.push(f.snapshot)
  const server = group(page, 'Server')
  await server.getByRole('button', { name: /Other pane.*List item 4/ }).waitFor()
  await page.getByRole('searchbox').fill('other pane')
  await server.getByRole('button', { name: /Other pane.*List item 4/ }).waitFor()
  assert.equal(await server.getByText(/Pane \d+/).count(), 0)
  await button(page, 'Saved').tap()
  const archive = group(page, 'Archive')
  await archive.getByRole('button', { name: /Other pane.*List item 2/ }).waitFor()
  assert.equal(await archive.getByText(/Pane \d+/).count(), 0)
}, { snapshot: multiWorkspace() })

mobile('phone steering keeps two complete lines and separate touch targets with the keyboard open', async ({ page }) => {
  await duplicatePane(page, 'Server').tap()
  const field = page.getByLabel('Message claude-code')
  await field.fill('First line\nSecond line')
  await page.evaluate(() => {
    Object.defineProperty(visualViewport, 'height', { value: 260 })
    visualViewport.dispatchEvent(new Event('resize'))
  })
  await page.locator('nav').waitFor({ state: 'hidden' })
  for (const name of ['Interrupt agent', 'Send']) {
    const box = await button(page, name).boundingBox()
    assert.ok(box.width >= 44 && box.height >= 44)
  }
  assert.ok(await field.evaluate((el) => el.clientWidth >= 220 && el.scrollHeight <= el.clientHeight + 1))
}, { snapshot: multiWorkspace() })

import { registerPolish } from './mobile-polish.mjs'
registerPolish(mobile)

mobile('session actions open over chat and return focus by touch and keyboard', async ({ page }) => {
  const panel = page.locator('.chat-panel')
  const show = button(page, 'Show session controls')
  const hide = button(page, 'Hide session controls')
  for (const width of [320, 555, 820, 1280]) {
    await page.setViewportSize({ width, height: 760 })
    assert.equal(await show.count(), 0)
    await chat(page)
    assert.equal(await panel.locator('header, .session-controls').filter({ visible: true }).count(), 0)
    assert.equal(await show.getAttribute('aria-expanded'), 'false')
    const thread = panel.locator('.thread')
    const height = (await thread.boundingBox()).height
    const shot = process.env.REMOTE_HEADER_SCREEN
    if (shot) await page.screenshot({ path: shot + '-' + width + '.png' })
    await show.tap()
    if (shot) await page.screenshot({ path: shot + '-' + width + '-open.png' })
    assert.ok(await hide.isVisible())
    assert.ok(await panel.locator('header').isVisible())
    assert.ok(await button(page, 'Live output').isVisible())
    assert.equal((await thread.boundingBox()).height, height)
    const sheet = page.getByRole('dialog', { name: 'Session actions' })
    assert.ok(await sheet.evaluate(el => el.matches(':modal') && el.scrollWidth <= el.clientWidth))
    await button(page, 'Live output').click()
    await page.getByText('12 passed').waitFor()
    await button(page, 'Back to chat').tap()
    await page.getByText('All tests passed.').waitFor()
    const more = button(page, 'More session actions')
    await more.tap()
    await page.keyboard.press('Escape')
    await sheet.waitFor({ state: 'detached' })
    assert.ok(await more.evaluate(el => document.activeElement === el))
    await show.tap()
    await hide.press('Enter')
    assert.ok(await show.evaluate(el => document.activeElement === el))
    assert.equal((await thread.boundingBox()).height, height)
    await show.press('Space')
    await back(page)
    await show.waitFor({ state: 'detached' })
  }
})
