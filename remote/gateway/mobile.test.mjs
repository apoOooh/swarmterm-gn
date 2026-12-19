// Exercise a real mobile browser and real gateway without production credentials.
// Only the identity provider and agent on the other end are simulated.
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { chromium } from '@playwright/test'
import { WebSocket } from 'ws'
import { gateway, random } from './relay.mjs'
import { channel, importSecret } from '../../src/remote/channel.ts'

test(
  'phone pairs, reads chat, sends to the selected generation, reconnects and reads live output',
  { timeout: 90000 },
  async (t) => {
    const user = { owner: 'test', expires: Date.now() + 60000 }
    const origin = 'https://swarmterm.rudelbruder.de'
    const api = gateway({ origin, filename: ':memory:', authenticate: () => user })
    api.listen(0, '127.0.0.1')
    await once(api, 'listening')
    const host = '127.0.0.1:' + api.address().port
    const id = random(),
      token = random(),
      enroll = random(),
      secret = random()
    const open = () => new WebSocket('ws://' + host + '/ws/desktop', { origin: 'http://tauri.localhost' })
    const first = open()
    await once(first, 'open')
    first.send(JSON.stringify({ id, token, enroll }))
    await once(first, 'message')
    const registration = await fetch('http://' + host + '/api/enroll', {
      method: 'POST',
      headers: { origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: enroll }),
    })
    assert.equal(registration.status, 200)
    const pc = open()
    await once(pc, 'open')
    pc.send(JSON.stringify({ id, token }))
    await once(pc, 'message')
    let link,
      nonce,
      queue = Promise.resolve(),
      paired
    const writes = []
    let browserSocket, holdInventory, rejectPair = false
    let generation = 'g2'
    const created = []
    const recentRequests = []
    let listed = 0
    let nextScan = 0
    const actions = []
    const inventory = () => ({
      id: 'inventory',
      workspaces: [
        {
          id: 'w',
          name: 'SwarmTerm GN ' + 'workspace'.repeat(8),
          panes: [
            { id: 'other', name: 'Other pane', agent: 'codex', status: 'idle', generation, history: generation === 'g4' },
            {
              id: 'p',
              name: 'Remote access',
              agent: 'codex',
              status: 'idle',
              generation: 'g1',
              history: true,
            },
          ],
        },
      ],
    })
    let earlier
    pc.on('message', (raw) => {
      queue = queue.then(async () => {
        const msg = JSON.parse(raw.toString())
        if (msg.kind === 'joined') {
          nonce = random()
          link = undefined
          pc.send(nonce)
          return
        }
        if (msg.kind !== 'data') return
        if (!link) {
          link = await channel(await importSecret(paired ?? secret), nonce, msg.value, true)
          return
        }
        const q = await link.open(msg.value)
        async function send(data) {
          pc.send(await link.seal(data))
        }
        if (q.id === 'hello') {
          const id = paired ? 'ready' : 'paired'
          paired ??= q.replacement
          return send({ id })
        }
        if (q.op === 'watch') {
          if (q.paneId === 'other') await holdInventory
          await send(inventory())
          if (q.paneId) {
            assert.equal(q.generation, q.paneId === 'other' ? generation : 'g1')
            await send({
              id: 'content',
              target: 'w/' + q.paneId,
              generation: q.generation,
              ...(generation === 'g3' && q.paneId === 'other'
                ? { error: 'Cannot read conversation' }
                : q.text === 'live'
                ? { output: '12 passed' }
                : {
                    page: {
                      found: true,
                      older: '1',
                      messages: [
                        { role: 'user', text: 'Run the tests.', key: '1' },
                        { role: 'assistant', text: 'All tests passed.', key: '2' },
                      ],
                    },
                  }),
            })
            await send({ id: 'content', target: 'w/' + q.paneId, generation: 'old', error: 'Stale content' })
          }
        } else if (q.op === 'session.list' || q.recentId) {
          recentRequests.push([q.op, q.workspaceId, q.recentId, q.before])
          if (q.op === 'session.list') {
            if (Date.now() < nextScan) return send({ id: q.id, error: 'Scan throttled' })
            nextScan = Date.now() + 3000
            listed++
            const item = { id: 'handle-' + listed, name: 'Earlier project', agent: 'codex', updatedAtMs: 42 }
            return send({ id: q.id, recent: listed === 1 ? [] : [item] })
          }
          if (q.recentId === 'handle-2') return send({ id: q.id, error: 'Unavailable or stale target' })
          if (q.op === 'session.resume') return send({ id: q.id })
          return send({
            id: q.id,
            page: {
              found: true,
              older: q.before ? undefined : 'cursor',
              messages: [{ role: 'assistant', text: q.before ? 'First entry' : 'Last entry', key: q.before || 'tail' }],
            },
          })
        } else if (q.op === 'thread.get') {
          if (earlier) {
            return send({
              id: q.id,
              page: {
                found: true,
                messages: [{ role: 'assistant', text: 'Previous response. '.repeat(100), key: '0' }],
              },
            })
          }
          earlier = q
          return
        } else if (q.op === 'agent.answer' || q.op === 'agent.interrupt') {
          actions.push([q.op, q.paneId, q.generation, q.action, q.text])
          return send({ id: q.id, note: 'Action received ' + actions.length })
        } else if (q.op === 'session.create') {
          created.push(q)
          return send({ id: q.id, note: 'Created session' })
        } else if (q.op === 'prompt.send') {
          writes.push(q)
          if (writes.length === 2) return browserSocket.close()
          if (writes.length === 3) {
            generation = 'g4'
            await send(inventory())
            return
          }
        }
        await send({ id: q.id })
      })
    })
    const browser = await chromium.launch()
    t.after(async () => {
      await browser.close()
      pc.terminate()
      api.close()
    })
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    })
    page.setDefaultTimeout(12000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    let expired = false
    await page.context().route(origin + '/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (path === '/auth/login') {
        expired = false
        return route.fulfill({ contentType: 'text/html', body: '<script>location.replace("/")</script>' })
      }
      if (path === '/api/devices' && expired) return route.fulfill({ status: 401 })
      if (path === '/api/devices')
        return route.fulfill({ response: await route.fetch({ url: 'http://' + host + path }) })
      const file = path === '/' ? '/index.html' : path
      const body = await readFile(new URL('../web/dist' + file, import.meta.url))
      return route.fulfill({
        body,
        contentType: file.endsWith('js')
          ? 'application/javascript'
          : file.endsWith('css')
            ? 'text/css'
            : 'text/html',
      })
    })
    await page.routeWebSocket('wss://swarmterm.rudelbruder.de/ws/browser', async (front) => {
      if (rejectPair) return front.close()
      const back = new WebSocket('ws://' + host + '/ws/browser', { origin })
      browserSocket = back
      const queue = []
      front.onMessage((data) => (back.readyState === 1 ? back.send(data) : queue.push(data)))
      back.on('open', () => queue.forEach((x) => back.send(x)))
      back.on('message', (data) => front.send(data.toString()))
      front.onClose(() => back.close())
      back.on('close', () => front.close())
    })
    await page.goto(origin + '/#pair=' + id + '.' + secret)
    await page.getByText('Remote access', { exact: true }).click()
    await page.getByText('All tests passed.').waitFor()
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
    if (process.env.REMOTE_SCREEN) await page.screenshot({ path: process.env.REMOTE_SCREEN })
    await page.setViewportSize({ width: 320, height: 480 })
    await checkComposer()
    await page.locator('textarea').fill('Review again')
    await page.getByText('Earlier messages').click()
    await page.getByText('Live output', { exact: true }).click()
    await page.getByText('12 passed').waitFor()
    assert.equal(earlier.generation, 'g1')
    await page.getByText('Chat', { exact: true }).click()
    await page.getByText('All tests passed.').waitFor()
    pc.send(await link.seal({
      id: earlier.id,
      page: { found: true, messages: [{ role: 'assistant', text: 'Stale history', key: '0' }] },
    }))
    await page.getByText('Send', { exact: true }).waitFor()
    assert.equal(await page.locator('textarea').inputValue(), 'Review again')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320)
    await page.getByText('Send', { exact: true }).click()
    await page.waitForFunction(() => document.querySelector('textarea')?.value === '')
    assert.equal(await page.getByText('Stale history').count(), 0)
    assert.equal(writes.length, 1)
    assert.equal(writes[0].generation, 'g1')
    assert.equal(writes[0].text, 'Review again')
    await page.getByText('Earlier messages').click()
    await page.getByText('↓ Latest').click()
    await page.setViewportSize({ width: 320, height: 340 })
    await page.locator('textarea').fill('Unconfirmed')
    await page.waitForFunction(() => {
      const thread = document.querySelector('.thread')
      return thread.scrollHeight - thread.scrollTop - thread.clientHeight < 2 &&
        document.querySelector('footer').getBoundingClientRect().bottom <= innerHeight
    })
    await page.setViewportSize({ width: 320, height: 480 })
    await page.getByText('Send', { exact: true }).click()
    await page.getByText(/Connecting to PC/).waitFor()
    assert.equal(await page.getByLabel('Unsent draft').inputValue(), 'Unconfirmed')
    await page.getByText('All tests passed.').waitFor({ timeout: 10000 })
    assert.equal(await page.locator('textarea').inputValue(), 'Unconfirmed')
    assert.equal(writes.length, 2)
    expired = true
    browserSocket.close()
    await page.getByText(/Session expired/).waitFor({ timeout: 10000 })
    const popup = page.context().waitForEvent('page', { timeout: 15000 })
    await page.getByText('Sign in again', { exact: true }).click()
    const auth = await popup
    await auth.getByText(/Return to your original tab/).waitFor({ timeout: 15000 })
    assert.equal(await auth.evaluate(() => sessionStorage.getItem('reauth')), null)
    await auth.close()
    await page.getByText('All tests passed.').waitFor({ timeout: 10000 })
    assert.equal(await page.locator('textarea').inputValue(), 'Unconfirmed')
    assert.equal(writes.length, 2)
    await page.locator('textarea').fill('')
    await page.getByText('‹ Sessions').click()
    const search = page.getByRole('searchbox')
    await search.fill('unknown session')
    await page.getByText('No matching sessions.').waitFor()
    await page.getByText('Clear search').click()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320)
    assert.equal(recentRequests.length, 0)
    await page.getByText('Remote access', { exact: true }).click()
    await page.getByLabel('Message codex').fill('Stay with original session')
    browserSocket.close()
    await page.getByText(/Connecting to PC/).waitFor()
    await page.getByText('‹ Sessions').click()
    await page.getByText('Remote access', { exact: true }).waitFor({ timeout: 15000 })
    await page.getByText('codex · Draft').waitFor()
    await page.getByRole('button', { name: /^Recent sessions for SwarmTerm GN / }).click()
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
    page.once('dialog', (d) => d.dismiss())
    await resume.click()
    assert.equal(recentRequests.length, 6)
    page.once('dialog', (d) => d.accept())
    await resume.click()
    await page.getByText('Session resumed on PC.').waitFor()
    assert.deepEqual(recentRequests, [
      ['session.list', 'w', undefined, undefined],
      ['session.list', 'w', undefined, undefined],
      ['thread.get', 'w', 'handle-2', undefined],
      ['session.list', 'w', undefined, undefined],
      ['thread.get', 'w', 'handle-3', undefined],
      ['thread.get', 'w', 'handle-3', 'cursor'],
      ['session.resume', 'w', 'handle-3', undefined],
    ])
    await page.getByText('Remote access', { exact: true }).click()
    assert.equal(await page.getByLabel('Message codex').inputValue(), 'Stay with original session')
    await page.getByLabel('Message codex').fill('')
    await page.getByText('‹ Sessions').click()
    await page.getByRole('button', { name: /^Recent sessions for SwarmTerm GN / }).click()
    await page.getByText('Earlier project', { exact: true }).waitFor()
    browserSocket.close()
    await page.getByText(/Connection or workspace changed/).waitFor({ timeout: 15000 })
    await page.getByText('Remote access', { exact: true }).waitFor()
    assert.equal(listed, 4)
    assert.equal(await page.getByText('Earlier project', { exact: true }).count(), 0)
    await page.getByText('Workspace actions').click()
    await page.getByText('New session', { exact: true }).click()
    await page.getByRole('button', { name: 'Codex', exact: true }).click()
    await page.getByText('Created session').waitFor()
    assert.equal(created[0].generation, 'g2')
    assert.equal(created[0].paneId, 'other')
    await page.getByText('New session', { exact: true }).click()
    await page.getByText('Choose an agent').waitFor()
    generation = 'changed'
    pc.send(await link.seal(inventory()))
    await page.getByText('Choose an agent').waitFor({ state: 'hidden' })
    assert.equal(created.length, 1)
    let release
    holdInventory = new Promise((resolve) => { release = resolve })
    await page.getByText('Other pane').click()
    await page.locator('textarea').fill('New pane draft')
    release()
    await page.getByText('12 passed').waitFor()
    assert.equal(await page.locator('textarea').inputValue(), 'New pane draft')
    generation = 'g3'
    browserSocket.close()
    await page.getByText(/Connecting to PC/).waitFor()
    await page.getByText('‹ Sessions').click()
    await page.getByText('Other pane').click({ timeout: 15000 })
    await page.getByText('Cannot read conversation').waitFor({ timeout: 10000 })
    const composer = page.getByLabel('Message codex')
    assert.equal(await composer.inputValue(), '')
    await page.getByText('Previous draft').click()
    assert.equal(await page.getByLabel('Previous message').inputValue(), 'New pane draft')
    await page.getByText('Discard previous message').click()
    await composer.fill('First message')
    await page.getByText('Send', { exact: true }).click()
    await page.getByText('Delivery unconfirmed').click()
    assert.equal(await page.getByLabel('Previous message').inputValue(), 'First message')
    assert.equal(await composer.inputValue(), '')
    pc.send(await link.seal({ id: writes[2].id }))
    await page.getByText('Sent to previous session').waitFor()
    assert.equal(await composer.inputValue(), '')
    await page.goto('about:blank')
    rejectPair = true
    await page.goto(origin + '/#pair=' + id + '.' + random())
    await page.getByText(/Disconnected/).waitFor()
    await page.getByText('Cancel pairing').click()
    assert.equal(await page.evaluate(() => sessionStorage.hasOwnProperty('pair')), false)
    rejectPair = false
    await page.getByText('Connect', { exact: true }).click()
    await page.getByText('Remote access', { exact: true }).click()
    await page.getByText('Live output', { exact: true }).click()
    await page.getByText('12 passed').waitFor()
    // Keep the conversation generation fixed as new questions and tasks replace each other.
    async function updateAction(change) {
      const snapshot = inventory()
      Object.assign(snapshot.workspaces[0].panes[1], change)
      queue = queue.then(async () => pc.send(await link.seal(snapshot)))
      await queue
    }
    const answer = page.getByRole('button', { name: 'Confirm highlighted answer' })
    const confirmations = []
    page.on('dialog', async (dialog) => {
      confirmations.push(dialog.type())
      if (confirmations.length === 1) await dialog.dismiss()
      else await dialog.accept()
    })
    await updateAction({ status: 'blocked', question: 'Run checks?', action: 'question-1' })
    await page.getByText('Run checks?', { exact: true }).waitFor()
    await answer.click()
    await updateAction({ status: 'blocked', question: 'Save changes?', action: 'question-2' })
    await page.getByText('Save changes?', { exact: true }).waitFor()
    await answer.click()
    await page.getByText('Action received 1').waitFor()
    assert.deepEqual(confirmations, ['confirm', 'confirm'])

    await updateAction({ status: 'working', action: 'task-1' })
    const interrupt = page.getByRole('button', { name: 'Interrupt agent' })
    await interrupt.waitFor()
    await updateAction({ status: 'working', action: 'task-2', name: 'Next task' })
    await page.getByText('Next task', { exact: true }).waitFor()
    await interrupt.click()
    await page.getByText('Action received 2').waitFor()
    assert.deepEqual(actions, [
      ['agent.answer', 'p', 'g1', 'question-2', 'Save changes?'],
      ['agent.interrupt', 'p', 'g1', 'task-2', undefined],
    ])
    assert.equal(writes.length, 3)
    assert.deepEqual(errors, [])
  },
)
