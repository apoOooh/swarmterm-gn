import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { gateway } from '../gateway/relay.mjs'

const { WebSocket } = createRequire(new URL('../gateway/package.json', import.meta.url))('ws')
const origin = 'https://swarmterm.rudelbruder.de'
export const denyExternal = [
  '--no-proxy-server',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE *.localhost, EXCLUDE 127.0.0.1',
  '--disable-background-networking',
]

// Both real clients keep their secure origins. Replace only transport, before
// any app socket is constructed. Never fall back to a live HTTP or WS request.
export async function localRelay() {
  const identity = { owner: 'offline', expires: Date.now() + 300000 }
  const api = gateway({ origin, filename: ':memory:', authenticate: () => identity })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  const host = '127.0.0.1:' + api.address().port
  const sockets = new Set()
  let enrollment, phone, joins = 0, largeFrames = 0

  function bridge(front, desktop) {
    const path = desktop ? '/ws/desktop' : '/ws/browser'
    if (front.url() !== 'wss://' + new URL(origin).host + path) return front.close()
    const back = new WebSocket('ws://' + host + path, {
      origin: desktop ? 'http://tauri.localhost' : origin,
    })
    sockets.add(back)
    if (!desktop) phone = back
    const queue = []
    let first = true
    front.onMessage((data) => {
      if (first && desktop) {
        first = false
        const { enroll } = JSON.parse(data)
        if (enroll) enrollment = enroll
      }
      if (back.readyState === WebSocket.CONNECTING) queue.push(data)
      else if (back.readyState === WebSocket.OPEN) back.send(data)
    })
    front.onClose(() => back.terminate())
    back.on('open', () => queue.forEach((value) => back.send(value)))
    back.on('error', () => back.terminate())
    back.on('close', () => {
      sockets.delete(back)
      void front.close().catch(() => {})
    })
    back.on('message', (data) => {
      // Count only ciphertext sizes. All non-media fixtures are tiny.
      if (!desktop && data.length > 64 * 1024) largeFrames++
      if (!desktop && JSON.parse(data.toString()).kind === 'joined') joins++
      front.send(data.toString())
    })
  }
  return {
    get enrollment() { return enrollment },
    get phoneClosed() { return phone?.readyState === WebSocket.CLOSED },
    get largeFrames() { return largeFrames },
    get joins() { return joins },
    disconnect() { phone.terminate() },
    desktop(page) { return page.routeWebSocket('**/*', (front) => bridge(front, true)) },
    async mobile(page) {
      await page.routeWebSocket('**/*', (front) => bridge(front, false))
      await page.route('**/*', async (route) => {
        const request = route.request()
        const url = new URL(request.url())
        if (url.origin !== origin) return route.abort()
        const path = url.pathname
        if (['/api/enroll', '/api/devices'].includes(path)) {
          const response = await fetch('http://' + host + path, {
            method: request.method(),
            body: request.postData() ?? undefined,
            headers: { origin, 'Content-Type': request.headers()['content-type'] ?? '' },
          })
          return route.fulfill({
            status: response.status, contentType: 'application/json', body: await response.text(),
          })
        }
        const file = path === '/' ? '/index.html' : path
        if (!/^\/(index\.html|assets\/[\w.-]+\.(js|css))$/.test(file)) return route.abort()
        const body = await readFile(new URL('../web/dist' + file, import.meta.url))
        const type = file.endsWith('.js') ? 'application/javascript'
          : file.endsWith('.css') ? 'text/css' : 'text/html'
        return route.fulfill({ contentType: type + '; charset=utf-8', body })
      })
      // A same-document fragment change wouldn't execute the app's boot code.
      return async (fragment) => {
        await page.goto('about:blank')
        await page.goto(origin + '/#' + fragment)
      }
    },
    close() {
      for (const socket of sockets) socket.terminate()
      api.close()
      api.closeAllConnections()
    },
  }
}
