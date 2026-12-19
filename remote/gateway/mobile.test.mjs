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
  { timeout: 45000 },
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
          await send({
            id: 'inventory',
            workspaces: [
              {
                id: 'w',
                name: 'SwarmTerm GN',
                panes: [
                  { id: 'other', name: 'Other pane', agent: 'codex', status: 'idle', generation },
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
          if (q.paneId)
            await send({
              id: 'content',
              target: 'w/' + q.paneId,
              ...(generation === 'g3' && q.paneId === 'other'
                ? { error: 'Cannot read conversation' }
                : q.text === 'live'
                ? { output: '12 passed' }
                : {
                    page: {
                      found: true,
                      messages: [
                        { role: 'user', text: 'Run the tests.', key: '1' },
                        { role: 'assistant', text: 'All tests passed.', key: '2' },
                      ],
                    },
                  }),
            })
        } else if (q.op === 'prompt.send') {
          writes.push(q)
          if (writes.length === 2) return browserSocket.close()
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
    page.setDefaultTimeout(5000)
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
    if (process.env.REMOTE_SCREEN) await page.screenshot({ path: process.env.REMOTE_SCREEN })
    await page.locator('textarea').fill('Review again')
    await page.getByText('Send', { exact: true }).click()
    await page.waitForFunction(() => document.querySelector('textarea')?.value === '')
    assert.equal(writes.length, 1)
    assert.equal(writes[0].generation, 'g1')
    assert.equal(writes[0].text, 'Review again')
    await page.locator('textarea').fill('Unconfirmed')
    await page.getByText('Send', { exact: true }).click()
    await page.getByText(/Connecting to PC/).waitFor()
    assert.equal(await page.getByLabel('Unsent draft').inputValue(), 'Unconfirmed')
    await page.getByText('All tests passed.').waitFor({ timeout: 10000 })
    assert.equal(await page.locator('textarea').inputValue(), 'Unconfirmed')
    assert.equal(writes.length, 2)
    expired = true
    browserSocket.close()
    await page.getByText(/Session expired/).waitFor({ timeout: 10000 })
    const popup = page.context().waitForEvent('page', { timeout: 5000 })
    await page.getByText('Sign in again', { exact: true }).click()
    const auth = await popup
    await auth.getByText(/Return to your original tab/).waitFor({ timeout: 5000 })
    await auth.close()
    await page.getByText('All tests passed.').waitFor({ timeout: 10000 })
    assert.equal(await page.locator('textarea').inputValue(), 'Unconfirmed')
    assert.equal(writes.length, 2)
    await page.locator('textarea').fill('')
    await page.getByText('‹ Sessions').click()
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
    await page.getByText('Cannot read conversation').waitFor({ timeout: 10000 })
    assert.equal(await page.locator('textarea').inputValue(), '')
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
    assert.equal(writes.length, 2)
    assert.deepEqual(errors, [])
  },
)
