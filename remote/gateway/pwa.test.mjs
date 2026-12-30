// The files that make the page installable, served with the vhost's own headers.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { chromium } from '@playwright/test'

const read = (path, encoding) => readFileSync(new URL('../' + path, import.meta.url), encoding)
const dist = (name, encoding) => read('web/dist/' + name, encoding)
const manifest = JSON.parse(dist('manifest.webmanifest', 'utf8'))
const types = {
  html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png', svg: 'image/svg+xml',
  webmanifest: 'application/manifest+json',
}
const headers = Object.fromEntries(
  [...read('deploy/zz-swarmterm.rudelbruder.de.conf', 'utf8').matchAll(/^\s*Header always set (\S+) (?:"([^"]*)"|(\S+))\s*$/gm)]
    .map(([, name, quoted, plain]) => [name, quoted ?? plain]))

let server, browser, origin
before(async () => {
  server = createServer((request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname
    if (path === '/api/devices') return response.writeHead(200, { ...headers, 'Content-Type': 'application/json' }).end('[]')
    const name = path === '/' ? 'index.html' : path.slice(1)
    try {
      if (!/^(assets\/)?[\w-]+(\.[\w-]+)+$/.test(name)) throw Error()
      const body = dist(name)
      response.writeHead(200, { ...headers, 'Content-Type': types[name.split('.').at(-1)] }).end(body)
    } catch {
      response.writeHead(404, headers).end()
    }
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  origin = 'http://127.0.0.1:' + server.address().port
  // Installation is part of the full browser, not of the headless shell.
  browser = await chromium.launch({ channel: 'chromium' })
})
after(async () => {
  await browser?.close()
  server?.closeAllConnections()
  server?.close()
})

const icons = [
  ...manifest.icons.map(({ src, sizes, purpose }) => ({ src, size: parseInt(sizes), square: purpose === 'maskable' })),
  { src: '/apple-touch-icon.png', size: 180, square: true },
  { src: '/badge-96.png', size: 96 },
]

test('the manifest keeps its identity and names every icon it needs', () => {
  const { id, scope, start_url, display, short_name, icons } = manifest
  // Another id would turn an installed app into a different one.
  assert.deepEqual({ id, scope, start_url, display, short_name },
    { id: '/', scope: '/', start_url: '/', display: 'standalone', short_name: 'SwarmTerm' })
  assert.deepEqual(icons.map(({ sizes, type, purpose = 'any' }) => [sizes, type, purpose]), [
    ['192x192', 'image/png', 'any'], ['512x512', 'image/png', 'any'],
    ['192x192', 'image/png', 'maskable'], ['512x512', 'image/png', 'maskable'],
  ])
  const html = dist('index.html', 'utf8')
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest"/)
  assert.match(html, /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png"/)
})

test('the icons have their stated size and survive every mask', async () => {
  const page = await browser.newPage()
  await page.goto(origin)
  for (const { src, size, square } of icons) {
    const png = dist(src.slice(1))
    assert.equal(png.toString('latin1', 1, 4), 'PNG', src)
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [size, size], src)
    const found = await page.evaluate(async ({ src, size }) => {
      const image = new Image()
      image.src = src
      await image.decode()
      const canvas = Object.assign(document.createElement('canvas'), { width: size, height: size })
      const context = canvas.getContext('2d')
      context.drawImage(image, 0, 0)
      const { data } = context.getImageData(0, 0, size, size)
      const at = (x, y) => (y * size + x) * 4
      const corners = [[0, 0], [size - 1, 0], [0, size - 1], [size - 1, size - 1]].map(([x, y]) => data[at(x, y) + 3])
      // The sign is much brighter than its tile. How far does it reach from the centre?
      let reach = 0, opaque = true, colored = false
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
        const [r, g, b, a] = data.slice(at(x, y), at(x, y) + 4)
        opaque &&= a === 255
        colored ||= a > 0 && (r !== g || g !== b)
        if (a > 127 && g > 100) reach = Math.max(reach, Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2) / size)
      }
      return { corners, reach, opaque, colored }
    }, { src, size })
    assert.ok(found.reach > 0.2, src + ' shows the sign')
    if (square) {
      assert.equal(found.opaque, true, src + ' must fill its square')
      assert.ok(found.reach <= 0.4, src + ' leaves the safe area')
    } else assert.deepEqual(found.corners, [0, 0, 0, 0], src)
    if (src.startsWith('/badge')) assert.equal(found.colored, false, 'Android uses the shape only')
  }
  await page.close()
})

test('Chromium accepts the page as an app under the deployed headers', async () => {
  const policy = headers['Content-Security-Policy']
  assert.match(policy, /manifest-src 'self'/)
  assert.equal(headers['Cache-Control'], 'no-store')
  const context = await browser.newContext()
  const page = await context.newPage()
  const problems = []
  page.on('console', (message) => { if (message.type() === 'error') problems.push(message.text()) })
  page.on('pageerror', (error) => problems.push(error.message))
  await page.goto(origin)
  await page.getByRole('heading', { name: 'Your computers' }).waitFor()
  const cdp = await context.newCDPSession(page)
  const app = await cdp.send('Page.getAppManifest')
  assert.equal(app.url, origin + '/manifest.webmanifest')
  assert.deepEqual(app.errors, [])
  const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors')
  // A test profile counts as incognito, where nothing can be installed.
  assert.deepEqual(installabilityErrors.map(({ errorId }) => errorId).filter((id) => id !== 'in-incognito'), [])
  // DevTools cannot emulate the display mode, so check that the rule arrives.
  const contained = await page.evaluate(() => [...document.styleSheets].flatMap((sheet) => [...sheet.cssRules])
    .some((rule) => rule.media?.mediaText === '(display-mode: standalone)' && /overscroll-behavior-y: contain/.test(rule.cssText)))
  assert.equal(contained, true, 'Pulling down must not reload an installed window')
  assert.deepEqual(problems, [])
  await context.close()
})
