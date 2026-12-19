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
  { timeout: 35000 },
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
          await send({
            id: 'inventory',
            workspaces: [
              {
                id: 'w',
                name: 'SwarmTerm GN',
                panes: [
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
              target: 'w/p',
              ...(q.text === 'live'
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
        } else if (q.op === 'prompt.send') writes.push(q)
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
    await page.route(origin + '/**', async (route) => {
      const path = new URL(route.request().url()).pathname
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
      const back = new WebSocket('ws://' + host + '/ws/browser', { origin })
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
    await page.reload()
    await page.getByText('Remote access', { exact: true }).click()
    await page.getByText('Live output', { exact: true }).click()
    await page.getByText('12 passed').waitFor()
    assert.equal(writes.length, 1)
    assert.deepEqual(errors, [])
  },
)
