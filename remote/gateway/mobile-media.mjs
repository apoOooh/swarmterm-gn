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
  await page.locator('.assistant').first().waitFor()
  return page.getByRole('dialog')
}

async function failedTiles(f, dialog) {
  f.respond = () => ({ error: 'Unavailable' })
  await f.page.getByRole('button', { name: 'Show session controls' }).tap()
  await button(f.page, 'Open media, 2 new of 2').click()
  // A video never loads on its own, so its tile cannot fail either.
  await dialog.locator('.media-retry').waitFor()
  assert.deepEqual(reads(f).map((q) => q.mediaId), [screen.id])
}

export function registerMedia(mobile) {
  mobile('history images survive reloading, paging and opening outside the recent gallery', async f => {
    const { page } = f
    const png = Buffer.from(await page.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1]), 'base64')
    const preview = await page.evaluate(() => document.createElement('canvas').toDataURL('image/webp').split(',')[1])
    const path = '"C:\\Temp\\swarmterm-phone-abcdefghijklmnopqrstuvwx\\attachment.jpg"'
    const text = 'From history ' + path
    const item = { ...screen, id: 'outside', inline: true, small: true, bytes: png.length }
    const media = [{ start: text.indexOf('"'), end: text.length, id: item.id, item }]
    f.respond = q => {
      if (q.op === 'thread.get') return { page: { found: true, messages: [
        { role: 'user', text, key: 'old', media },
        { role: 'assistant', text: 'C:/shot.png', key: 'linked',
          media: [{ ...media[0], start: 0, end: 11 }] },
      ] } }
      assert.equal(q.mediaId, item.id)
      assert.equal(q.generation, 'g1')
      assert.equal(q.paneId, 'p')
      if (q.op === 'media.thumb') return { thumb: { mime: 'image/webp', data: preview } }
      return { chunk: chunk(png, q.offset) }
    }
    for (let visit = 0; visit < 2; visit++) {
      if (visit) await page.reload()
      await chat(f)
      await page.getByText('All tests passed.').waitFor()
      const earlier = button(page, 'Earlier messages')
      if (await earlier.count()) await earlier.tap()
      const row = page.locator('[data-message="old"]')
      await row.scrollIntoViewIfNeeded()
      await row.locator('img').evaluate(img => img.decode())
      assert.ok(!(await row.textContent()).includes('swarmterm-phone'))
      await page.locator('[data-message="linked"] img').evaluate(img => img.decode())
      await row.locator('.media-link').tap()
      const dialog = page.getByRole('dialog', { name: 'Session media' })
      await dialog.locator('img').evaluate(img => img.decode())
      await button(dialog, 'Actual size').tap()
      await button(dialog, 'Fit image').tap()
      await button(dialog, 'Draw').tap()
      await button(page, 'Cancel drawing').tap()
      await button(dialog, 'Close media').tap()
      await dialog.waitFor({ state: 'detached' })
    }
    assert.equal(reads(f).length, 2)
  })

  mobile('history images keep their pane binding across switches and reconnects', async f => {
    const { page } = f
    await page.setViewportSize({ width: 1100, height: 740 })
    const preview = await page.evaluate(() => document.createElement('canvas').toDataURL('image/webp').split(',')[1])
    const text = '"C:/Temp/swarmterm-phone-abcdefghijklmnopqrstuvwx/attachment.png"'
    const item = { ...screen, inline: true, small: true }
    f.content = (_, data) => {
      if (data.page) {
        data.page.messages = [{ role: 'user', text, key: 'old', media: [{ start: 0, end: text.length, id: item.id, item }] }]
        delete data.page.older
      }
      return data
    }
    f.respond = q => {
      assert.equal(q.op, 'media.thumb')
      assert.equal(q.paneId, 'p')
      assert.equal(q.generation, 'g1')
      return { thumb: { mime: 'image/webp', data: preview } }
    }
    const original = page.getByText('Remote access', { exact: true })
    const thumbnail = page.locator('[data-message="old"] img')
    await original.click()
    await thumbnail.evaluate(img => img.decode())
    await page.getByText('Other pane', { exact: true }).click()
    await page.getByText('12 passed').waitFor()
    assert.equal(await thumbnail.count(), 0)
    await original.click()
    await thumbnail.evaluate(img => img.decode())
    f.disconnect()
    await thumbnail.waitFor({ state: 'detached' })
    await thumbnail.evaluate(img => img.decode())
  })

  mobile('history images explain removed attachments and older desktop paths', async f => {
    const { page } = f
    const text = '"C:/Temp/swarmterm-phone-abcdefghijklmnopqrstuvwx/attachment.png"'
    const item = { ...screen, inline: true, small: true }
    const missing = 'Attachment unavailable. The PC copy expired or was removed.'
    f.content = (_, data) => {
      data.page.messages = [
        { role: 'user', text, key: 'old' },
        { role: 'user', text, key: 'new', media: [{ start: 0, end: text.length, id: item.id, item }] },
      ]
      delete data.page.older
      return data
    }
    f.respond = () => ({ error: missing })
    await page.getByText('Remote access', { exact: true }).tap()
    await page.getByText(/Older PC copies/).tap()
    await page.getByText(text, { exact: true }).waitFor()
    await page.getByText(missing, { exact: true }).waitFor()
    await button(page, 'Retry preview of shot.png').tap()
    await page.locator('.media-link').tap()
    await page.getByRole('alert').filter({ hasText: missing }).waitFor()
  })

  const editable = structuredClone(snapshot)
  editable.workspaces[0].panes[1].files = true
  mobile('drawing on gallery media keeps horizontal strokes inside the editor and attaches a copy', async f => {
    const { page } = f
    await page.setViewportSize({ width: 390, height: 780 })
    const png = Buffer.from(await page.evaluate(() => {
      const c = document.createElement('canvas')
      c.width = 1248
      c.height = 1972
      c.getContext('2d').fillRect(0, 0, c.width, c.height)
      return c.toDataURL().split(',')[1]
    }), 'base64')
    f.respond = q => ({ chunk: chunk(png, q.offset) })
    f.content = (_, data) => {
      if (data.page) data.page.messages[1].text = '![Result](/private/shot.png)'
      return data
    }
    await chat(f)
    await button(page, 'Result').tap()
    await button(page, 'Draw').tap()
    await page.waitForFunction(() => document.querySelector('.draw-stage canvas')?.style.width)
    const editor = page.getByRole('dialog', { name: 'Annotate image' })
    await button(editor, 'Arrow').tap()
    const box = await editor.locator('canvas').boundingBox()
    await page.mouse.move(box.x + 30, box.y + 100)
    await page.mouse.down()
    await page.mouse.move(box.x + 190, box.y + 100, { steps: 8 })
    await page.mouse.up()
    await button(editor, 'Cancel drawing').tap()
    await button(editor, 'Keep editing').tap()
    const download = page.waitForEvent('download')
    await button(editor, 'Download marked copy').tap()
    assert.equal((await download).suggestedFilename(), 'shot (marked).png')
    await button(editor, 'Attach').tap()
    await button(page, 'Preview shot (marked).png').waitFor()
    assert.equal(f.requests.some(q => q.op === 'attachment.upload'), false)
  }, { snapshot: editable })


  mobile('media previews only visible matched links, decodes chunks and preserves the draft', async (f) => {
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
    await page.locator('.media-link img').evaluate((el) => el.decode())
    assert.equal(await page.locator('video,.answer a').count(), 0)
    await page.getByRole('button', { name: 'Show session controls' }).tap()
    await button(page, 'Open media, 2 new of 2').waitFor()
    await page.getByRole('button', { name: 'Hide session controls' }).tap()
    assert.equal(reads(f).length, 2)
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
    await page.getByRole('button', { name: 'Show session controls' }).tap()
    await button(page, 'Live output').click()
    await page.getByRole('button', { name: 'Show session controls' }).tap()
    await button(page, 'Open media, 1 new of 2').click()
    await dialog.getByText('shot.png', { exact: true }).waitFor()
    assert.equal(reads(f).filter((q) => q.mediaId === screen.id).length, 2)
    assert.deepEqual(external, [])
  }, { snapshot })

  mobile('media links require a unique match in this pane and follow inventory changes', async (f) => {
    const { page } = f
    f.content = (_, data) => {
      data.page.messages[1].text = 'Here is [Result](shots/shot.png) and [Other](other.png).'
      return data
    }
    await chat(f)
    const preview = button(page, 'Result')
    await preview.waitFor()
    const line = page.locator('.answer p').filter({ has: preview })
    assert.equal(await line.innerText(), 'Here is Result and Other.')
    assert.equal(await line.locator('.media-thumb').count(), 0)
    await page.locator('.answer .media-inline').waitFor()
    assert.equal(await preview.getAttribute('aria-description'), 'Preview shot.png')
    assert.equal(await preview.evaluate((el) => el.outerHTML.includes('shots/')), false)
    const changed = structuredClone(snapshot)
    const [other, current] = changed.workspaces[0].panes
    other.media = [{ ...screen, id: 'media3', name: 'other.png' }]
    current.media.push({ ...screen, id: 'media4' })
    await f.push(changed)
    await page.getByRole('button', { name: 'Show session controls' }).tap()
    await button(page, 'Open media, 3 new of 3').waitFor()
    assert.equal(await page.locator('.answer button, .answer a').count(), 0)
    assert.ok(reads(f).every((q) => q.mediaId === screen.id))
  }, { snapshot })

  mobile('media keeps legacy Windows links and rejects an unmatched annotated path', async f => {
    f.content = (_, data) => {
      data.page.messages = [
        { role: 'assistant', key: 'a', text: '[Older PC](C:/workspace/shot.png)' },
        { role: 'assistant', key: 'b', text: '[Wrong file](C:/elsewhere/shot.png)', media: [] },
      ]
      return data
    }
    await chat(f)
    await button(f.page, 'Older PC').waitFor()
    await f.page.getByText('Wrong file', { exact: true }).waitFor()
    assert.equal(await button(f.page, 'Wrong file').count(), 0)
    assert.equal(await f.page.locator('.media-inline').count(), 1)
  }, { snapshot })

  mobile('media gallery loads visible tiles, retries independently and navigates images', async (f) => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 640 })
    const dialog = await chat(f)
    const images = await page.evaluate(() => ['#017c79', '#8957ce', '#a95621'].map((color, i) => {
      const canvas = document.createElement('canvas')
      canvas.width = 640
      canvas.height = 480
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = color
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.fillStyle = '#ffffff88'
      ctx.beginPath()
      ctx.arc(420, 160, 96, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = '#fff'
      ctx.font = 'bold 68px sans-serif'
      ctx.fillText('Frame ' + (i + 1), 42, 408)
      return canvas.toDataURL().split(',')[1]
    }))
    assert.equal(reads(f).length, 0)
    let unavailable = true
    f.respond = (q) => unavailable && q.mediaId === 'id1' ? { error: 'Unavailable' }
      : { chunk: chunk(Buffer.from(images[Number(q.mediaId.slice(2)) % 3], 'base64')) }
    await page.getByRole('button', { name: 'Show session controls' }).tap()
    await button(page, 'Open media, 12 new of 12').click()
    await button(dialog, 'frame-3.png').locator('img').evaluate((el) => el.decode())
    assert.ok(!reads(f).some((q) => q.mediaId === 'id11'))
    unavailable = false
    await button(dialog, 'Retry preview of frame-2.png').click()
    await button(dialog, 'frame-2.png').locator('img').evaluate((el) => el.decode())
    assert.equal(await dialog.locator('strong').count(), 12)
    if (process.env.MEDIA_SCREENSHOTS) await page.screenshot({ path: process.env.MEDIA_SCREENSHOTS + '-grid.png' })
    await button(dialog, 'frame-2.png').click()
    await dialog.getByAltText('frame-2.png').evaluate((el) => el.decode())
    await button(dialog, 'Next media').click()
    await dialog.getByAltText('frame-3.png').evaluate((el) => el.decode())
    await page.keyboard.press('ArrowLeft')
    await dialog.getByText('2 / 12').waitFor()
    await button(dialog, 'Previous media').click()
    await dialog.getByAltText('frame-1.png').evaluate((el) => el.decode())
    await page.setViewportSize({ width: 640, height: 320 })
    assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight))
    if (process.env.MEDIA_SCREENSHOTS) await page.screenshot({ path: process.env.MEDIA_SCREENSHOTS + '-viewer.png' })
    await dialog.locator('.media-frame').evaluate((el) => {
      for (const [type, x] of [['touchstart', 240], ['touchend', 90]]) {
        const event = new Event(type, { bubbles: true })
        event.touches = event.changedTouches = [{ clientX: x, clientY: 100 }]
        el.dispatchEvent(event)
      }
    })
    await dialog.getByText('2 / 12').waitFor()
    await button(dialog, 'All media').click()
    assert.ok(await button(dialog, 'frame-2.png').evaluate((el) => document.activeElement === el))
  }, { snapshot: (() => {
    const many = structuredClone(snapshot)
    many.workspaces[0].panes[1].media = Array.from({ length: 12 }, (_, i) =>
      ({ ...screen, id: 'id' + i, name: 'frame-' + (i + 1) + '.png' }))
    return many
  })() })

  mobile('media gives the viewer priority over pending and queued thumbnails', async (f) => {
    const { page } = f
    const dialog = await chat(f)
    const pending = Promise.withResolvers()
    f.respond = (q) => { pending.resolve(q) }
    await page.getByRole('button', { name: 'Show session controls' }).tap()
    await button(page, 'Open media, 2 new of 2').click()
    const first = await pending.promise
    const next = first.mediaId === screen.id ? movie : screen
    await button(dialog, next.name).click()
    f.respond = () => ({ error: 'Unavailable' })
    await f.push({ id: first.id, chunk: chunk(Buffer.alloc(200000)) })
    await button(dialog, 'Retry').waitFor()
    assert.deepEqual(reads(f).map((q) => [q.mediaId, q.offset]), [[first.mediaId, 0], [next.id, 0]])
  }, { snapshot })

  mobile('media releases abort listeners after both completed and rejected transfers', async (f) => {
    const { page } = f
    const dialog = await chat(f)
    const png = await page.evaluate(() => {
      const proto = AbortSignal.prototype
      const { addEventListener, removeEventListener } = proto
      window.listeners = new Set()
      proto.addEventListener = function (type, listener, options) {
        if (type === 'abort') window.listeners.add(listener)
        return addEventListener.call(this, type, listener, options)
      }
      proto.removeEventListener = function (type, listener, options) {
        if (type === 'abort') window.listeners.delete(listener)
        return removeEventListener.call(this, type, listener, options)
      }
      return document.createElement('canvas').toDataURL().split(',')[1]
    })
    const bytes = Buffer.concat([Buffer.from(png, 'base64'), Buffer.alloc(200000)])
    f.respond = (q) => {
      if (q.mediaId === screen.id) return { chunk: chunk(bytes, q.offset) }
      if (q.offset) return { error: 'Unavailable' }
      return { chunk: { ...chunk(bytes), mime: 'video/webm' } }
    }
    await page.getByRole('button', { name: 'Show session controls' }).tap()
    await button(page, 'Open media, 2 new of 2').click()
    await button(dialog, screen.name).locator('img').evaluate((el) => el.decode())
    assert.equal(reads(f).length, 2)
    await button(dialog, movie.name).click()
    await button(dialog, 'Retry').waitFor()
    assert.equal(reads(f).length, 4)
    assert.equal(await page.evaluate(() => window.listeners.size), 0)
  }, { snapshot })

  mobile('media separates retry and open touch targets on narrow tiles', async (f) => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 640 })
    const dialog = await chat(f)
    await failedTiles(f, dialog)
    const open = button(dialog, screen.name)
    const retry = button(dialog, 'Retry preview of shot.png')
    const tile = await open.boundingBox()
    const action = await retry.boundingBox()
    assert.ok(action.y >= tile.y + tile.height && action.height >= 44 && tile.height >= 44)
    const png = await page.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1])
    f.respond = () => ({ chunk: chunk(Buffer.from(png, 'base64')) })
    await retry.tap()
    await open.locator('img').evaluate((el) => el.decode())
    await button(dialog, movie.name).tap()
    await dialog.getByText('2 / 2').waitFor()
  }, { snapshot })

  mobile('media keeps failed viewer idle across visibility changes until retry', async (f) => {
    const { page } = f
    const dialog = await chat(f)
    await failedTiles(f, dialog)
    await button(dialog, screen.name).click()
    await button(dialog, 'Retry').waitFor()
    const png = await page.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1])
    f.respond = () => ({ chunk: chunk(Buffer.from(png, 'base64')) })
    for (const hidden of [true, false]) {
      await page.evaluate((hidden) => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
        document.dispatchEvent(new Event('visibilitychange'))
      }, hidden)
      await page.waitForTimeout(150)
    }
    assert.equal(reads(f).length, 2)
    await button(dialog, 'Retry').click()
    await dialog.getByAltText(screen.name).evaluate((el) => el.decode())
    assert.equal(reads(f).length, 3)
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
      const png = await page.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1])
      f.respond = (q) => q.mediaId === movie.id
        ? { chunk: { ...chunk(Buffer.from(bytes), q.offset), mime: 'video/webm' } }
        : { chunk: chunk(Buffer.from(png, 'base64')) }
      await page.getByRole('button', { name: 'Show session controls' }).tap()
      await button(page, 'Open media, 2 new of 2').click()
      await button(dialog, screen.name).locator('img').evaluate((el) => el.decode())
      assert.equal(await button(dialog, movie.name).locator('img').count(), 0)
      assert.equal(await dialog.locator('strong').count(), 2)
      await button(dialog, movie.name).click()
      const video = dialog.locator('video[controls][playsinline]')
      await video.waitFor()
      await page.waitForFunction(() => document.querySelector('video')?.videoWidth === 160)
      assert.ok(await video.evaluate((el) => el.videoHeight === 96 && el.paused && !el.autoplay))
      assert.equal(reads(f).at(-1).mediaId, movie.id)
      const url = await video.getAttribute('src')
      assert.match(url, /^blob:/)
      await video.focus()
      await page.keyboard.press('ArrowLeft')
      assert.equal(await video.getAttribute('src'), url)
      await video.evaluate(async (el) => {
        window.previousVideo = el
        await el.play()
      })
      assert.equal(await video.evaluate((el) => el.paused), false)
      await button(dialog, 'Next media').click()
      await dialog.getByAltText(screen.name).evaluate((el) => el.decode())
      assert.ok(await page.evaluate(() => window.previousVideo.paused && !window.previousVideo.hasAttribute('src')))
      assert.equal(await page.evaluate(() => window.revoked), url)
      await button(dialog, 'Previous media').click()
      await video.waitFor()
      assert.ok(await video.evaluate((el) => el !== window.previousVideo && el.paused))
      const replacement = await video.getAttribute('src')
      assert.notEqual(replacement, url)
      f.disconnect()
      await dialog.waitFor({ state: 'detached' })
      assert.equal(await page.evaluate(() => window.revoked), replacement)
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
    await failedTiles(f, dialog)
    const bytes = Buffer.alloc(200000)
    const size = 16 * 1024 * 1024 + 1
    f.respond = () => ({ chunk: { ...chunk(bytes), size, version: '10:' + size + ':' + 'a'.repeat(64) } })
    await button(dialog, screen.name).click()
    await button(dialog, 'Retry').waitFor()
    assert.equal(reads(f).length, 2)
    f.respond = ({ offset }) => {
      const part = chunk(bytes, offset)
      if (offset) part.version = part.version.replace(/^10:/, '11:')
      return { chunk: part }
    }
    await button(dialog, 'Retry').click()
    await button(dialog, 'Retry').waitFor()
    assert.deepEqual(reads(f).slice(1).map((q) => q.offset), [0, 0, 192 * 1024])
    assert.equal(await page.evaluate(() => window.created), 0)
  }, { snapshot })

  for (const change of ['disconnect', 'generation switch']) {
    mobile('media stops a pending read on ' + change, async (f) => {
      const { page } = f
      const dialog = await chat(f)
      await failedTiles(f, dialog)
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
      assert.equal(reads(f).length, 2)
      assert.equal(await page.locator('img,video,progress').count(), 0)
    }, { snapshot })
  }

  mobile('media rejects malformed chunks and drops cancelled or overwritten previews', async (f) => {
    const { page } = f
    await page.setViewportSize({ width: 1100, height: 800 })
    const dialog = await chat(f)
    await failedTiles(f, dialog)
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
      f.respond = () => ({ error: 'Unavailable' })
      if (overwrite) {
        const updated = structuredClone(snapshot)
        updated.workspaces[0].panes[1].media[0].shownAt++
        await f.push(updated)
      } else await button(dialog, 'Cancel').click()
      await f.push({ id: q.id, chunk: chunk(Buffer.alloc(200000)) })
      await button(dialog, 'shot.png').waitFor()
      await dialog.locator('.media-retry').waitFor()
      assert.ok(reads(f).every((q) => q.offset === 0))
      assert.equal(await dialog.locator('img,progress').count(), 0)
    }
  }, { snapshot })
}
