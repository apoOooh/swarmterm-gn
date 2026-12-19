import assert from 'node:assert/strict'
import { inventory } from './mobile-fixture.mjs'

const screen = { id: 'media1', name: 'shot.png', kind: 'image', shownAt: 12 }
const movie = { id: 'media2', name: 'clip.webm', kind: 'video', shownAt: 10 }
const snapshot = inventory()
snapshot.workspaces[0].panes[1].media = [screen, movie]
const button = (page, name) => page.getByRole('button', { name, exact: true })
const reads = (f) => f.requests.filter((q) => q.op === 'media.read')
function chunk(bytes, offset = 0) {
  return {
    mime: 'image/png', size: bytes.length, version: '10:' + bytes.length + ':' + 'a'.repeat(64),
    data: bytes.subarray(offset, offset + 192 * 1024).toString('base64'),
  }
}

async function chat({ page }) {
  await page.getByText('Remote access', { exact: true }).click()
  await page.locator('.assistant').waitFor()
  return page.getByRole('dialog')
}

export function registerMedia(mobile) {
  mobile('media stays private until requested, decodes chunks and preserves the draft', async (f) => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 800 })
    await page.evaluate(() => {
      const revoke = URL.revokeObjectURL.bind(URL)
      URL.revokeObjectURL = (url) => { window.revoked = url; revoke(url) }
    })
    const external = []
    page.on('request', (request) => {
      if (request.url().startsWith('https://example.org/')) external.push(request.resourceType())
    })
    const png = Buffer.from(await page.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1]), 'base64')
    const bytes = Buffer.concat([png, Buffer.alloc(192 * 1024)])
    f.respond = (q) => ({ chunk: chunk(bytes, q.offset) })
    f.content = (_, data) => {
      if (!data.page) return data
      data.page.messages[1].text = '![Result](/private/shot.png) ![Hidden](https://example.org/shot.png)'
      return data
    }
    const dialog = await chat(f)
    await page.getByLabel('Message codex').fill('keep')
    assert.equal(await page.locator('img,video,.answer a').count(), 0)
    assert.equal(reads(f).length, 0)
    await button(page, 'Result').click()
    const img = dialog.getByAltText('shot.png')
    await img.evaluate((el) => el.decode())
    const url = await img.getAttribute('src')
    assert.match(url, /^blob:/)
    assert.equal(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), true)
    const target = { op: 'media.read', workspaceId: 'w', paneId: 'p', generation: 'g1', mediaId: screen.id }
    assert.deepEqual(reads(f).map(({ id, ...q }) => q), [
      { ...target, offset: 0 }, { ...target, offset: 192 * 1024, version: chunk(bytes).version },
    ])
    await button(dialog, 'Close media').click()
    await img.waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => window.revoked), url)
    assert.equal(await page.getByLabel('Message codex').inputValue(), 'keep')
    await button(page, 'Live output').click()
    await button(page, 'Open media, 1 new of 2').click()
    await dialog.getByText('shot.png', { exact: true }).waitFor()
    assert.equal(reads(f).length, 2)
    assert.deepEqual(external, [])
  }, { snapshot })

  mobile('media links require a unique match in this pane and follow inventory changes', async (f) => {
    const { page } = f
    f.content = (_, data) => {
      data.page.messages[1].text = '[Result](shots/shot.png) [Other](other.png)'
      return data
    }
    await chat(f)
    const preview = button(page, 'Result')
    await preview.waitFor()
    assert.equal(await preview.getAttribute('aria-description'), 'Preview shot.png')
    assert.equal(await preview.evaluate((el) => el.outerHTML.includes('shots/')), false)
    const changed = structuredClone(snapshot)
    const [other, current] = changed.workspaces[0].panes
    other.media = [{ ...screen, id: 'media3', name: 'other.png' }]
    current.media.push({ ...screen, id: 'media4' })
    await f.push(changed)
    await button(page, 'Open media, 3 new of 3').waitFor()
    assert.equal(await page.locator('.answer button, .answer a').count(), 0)
    assert.equal(reads(f).length, 0)
  }, { snapshot })

  // Chromium ships both the VP8 encoder and decoder. Other browser builds
  // vary by OS and package. Run all transport and lifecycle cases everywhere.
  if ((process.env.REMOTE_BROWSER ?? 'chromium') === 'chromium') {
    mobile('media shows inline video metadata and revokes its URL on disconnect', async (f) => {
      const { page } = f
      const dialog = await chat(f)
      const bytes = await page.evaluate(async () => {
        const revoke = URL.revokeObjectURL.bind(URL)
        URL.revokeObjectURL = (url) => { window.revoked = url; revoke(url) }
        const canvas = document.createElement('canvas')
        canvas.width = 160
        canvas.height = 96
        const ctx = canvas.getContext('2d')
        const stream = canvas.captureStream(12)
        try {
          const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' })
          const parts = []
          recorder.ondataavailable = (event) => parts.push(event.data)
          const done = new Promise((resolve, reject) => {
            recorder.onstop = resolve
            recorder.onerror = () => reject(Error('Recording failed'))
          })
          recorder.start()
          for (let frame = 0; frame < 8; frame++) {
            ctx.fillStyle = frame % 2 ? 'teal' : 'orange'
            ctx.fillRect(0, 0, canvas.width, canvas.height)
            await new Promise((resolve) => setTimeout(resolve, 100))
          }
          recorder.stop()
          await done
          return Array.from(new Uint8Array(await new Blob(parts).arrayBuffer()))
        } finally {
          stream.getTracks().forEach((track) => track.stop())
        }
      })
      f.respond = (q) => ({ chunk: { ...chunk(Buffer.from(bytes), q.offset), mime: 'video/webm' } })
      await button(page, 'Open media, 2 new of 2').click()
      await button(dialog, movie.name).click()
      const video = dialog.locator('video[controls][playsinline]')
      await video.waitFor()
      await page.waitForFunction(() => document.querySelector('video')?.videoWidth === 160)
      assert.ok(await video.evaluate((el) => el.videoHeight === 96 && el.paused && !el.autoplay))
      assert.equal(reads(f)[0].mediaId, movie.id)
      const url = await video.getAttribute('src')
      assert.match(url, /^blob:/)
      f.disconnect()
      await dialog.waitFor({ state: 'detached' })
      assert.equal(await page.evaluate(() => window.revoked), url)
    }, { snapshot })
  }

  mobile('media rejects oversized and version-changing replies before creating a URL', async (f) => {
    const { page } = f
    const dialog = await chat(f)
    await page.evaluate(() => {
      const create = URL.createObjectURL.bind(URL)
      window.created = 0
      URL.createObjectURL = (blob) => { window.created++; return create(blob) }
    })
    await button(page, 'Open media, 2 new of 2').click()
    const bytes = Buffer.alloc(200000)
    const size = 16 * 1024 * 1024 + 1
    f.respond = () => ({ chunk: { ...chunk(bytes), size, version: '10:' + size + ':' + 'a'.repeat(64) } })
    await button(dialog, screen.name).click()
    await button(dialog, 'Retry').waitFor()
    assert.equal(reads(f).length, 1)
    f.respond = ({ offset }) => {
      const part = chunk(bytes, offset)
      if (offset) part.version = part.version.replace(/^10:/, '11:')
      return { chunk: part }
    }
    await button(dialog, 'Retry').click()
    await button(dialog, 'Retry').waitFor()
    assert.deepEqual(reads(f).map((q) => q.offset), [0, 0, 192 * 1024])
    assert.equal(await page.evaluate(() => window.created), 0)
  }, { snapshot })

  for (const change of ['disconnect', 'generation switch']) {
    mobile('media stops a pending read on ' + change, async (f) => {
      const { page } = f
      const dialog = await chat(f)
      await button(page, 'Open media, 2 new of 2').click()
      const pending = Promise.withResolvers()
      f.respond = (q) => { pending.resolve(q) }
      await button(dialog, screen.name).click()
      const q = await pending.promise
      if (change === 'disconnect') {
        f.disconnect()
      } else {
        const updated = structuredClone(snapshot)
        updated.workspaces[0].panes[1].generation = 'g3'
        f.snapshot = updated
        await f.push(updated)
        await f.push({ id: q.id, chunk: chunk(Buffer.alloc(200000)) })
        await page.getByText('All tests passed.').waitFor()
      }
      await dialog.waitFor({ state: 'detached' })
      await page.waitForTimeout(200)
      assert.equal(reads(f).length, 1)
      assert.equal(await page.locator('img,video,progress').count(), 0)
    }, { snapshot })
  }

  mobile('media rejects malformed chunks and drops cancelled or overwritten previews', async (f) => {
    const { page } = f
    await page.setViewportSize({ width: 1100, height: 800 })
    const dialog = await chat(f)
    await button(page, 'Open media, 2 new of 2').click()
    const bad = { ...chunk(Buffer.from('abc')), data: '!!!!' }
    f.respond = () => ({ chunk: bad })
    await button(dialog, 'shot.png').click()
    await button(dialog, 'Retry').waitFor()
    assert.equal(await dialog.locator('img').count(), 0)
    for (const overwrite of [false, true]) {
      const pending = Promise.withResolvers()
      f.respond = (q) => { pending.resolve(q) }
      await button(dialog, overwrite ? 'shot.png' : 'Retry').click()
      const q = await pending.promise
      if (overwrite) {
        const updated = structuredClone(snapshot)
        updated.workspaces[0].panes[1].media[0].shownAt++
        await f.push(updated)
      } else await button(dialog, 'Cancel').click()
      await f.push({ id: q.id, chunk: chunk(Buffer.alloc(200000)) })
      await button(dialog, 'shot.png').waitFor()
      await page.waitForTimeout(200)
      assert.equal(reads(f).at(-1).offset, 0)
      assert.equal(await dialog.locator('img,progress').count(), 0)
    }
  }, { snapshot })
}
