import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { button } from './catalog.mjs'

const screen = 'offline-screen.png'
const clip = 'offline-clip.webm'

// Run before navigation in the harness's desktop Chromium, without a camera,
// microphone, application code or an external encoder.
export async function seedMedia(mobile, cwd) {
  assert.equal(mobile.url(), 'about:blank')
  const [png, webm] = await mobile.evaluate(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 384
    canvas.height = 320
    const ctx = canvas.getContext('2d', { alpha: false })
    const pixels = ctx.createImageData(canvas.width, canvas.height)
    // An incompressible background forces more than one guarded chunk.
    for (let i = 0; i < pixels.data.length; i += 65536)
      crypto.getRandomValues(pixels.data.subarray(i, i + 65536))
    for (let i = 3; i < pixels.data.length; i += 4) pixels.data[i] = 255
    ctx.putImageData(pixels, 0, 0)
    const image = canvas.toDataURL('image/png').split(',')[1]

    canvas.width = 160
    canvas.height = 96
    const stream = canvas.captureStream(12)
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' })
    const parts = []
    recorder.ondataavailable = (event) => parts.push(event.data)
    let timer
    const done = new Promise((resolve) => {
      recorder.onstop = () => resolve(new Blob(parts).arrayBuffer())
      recorder.onerror = () => resolve(null)
    })
    try {
      recorder.start()
      for (let i = 0; i < 12; i++) {
        ctx.fillStyle = i % 2 ? 'teal' : 'orange'
        ctx.fillRect(0, 0, 160, 96)
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      if (recorder.state !== 'inactive') recorder.stop()
      const buffer = await Promise.race([
        done,
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), 5000) }),
      ])
      if (!buffer) throw Error('video encoding failed or timed out')
      const bytes = new Uint8Array(buffer)
      return [image, btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''))]
    } finally {
      clearTimeout(timer)
      stream.getTracks().forEach((track) => track.stop())
    }
  })
  assert(Buffer.byteLength(png, 'base64') > 192 * 1024 && webm.length > 0)
  await writeFile(join(cwd, screen), png, { encoding: 'base64', flag: 'wx' })
  await writeFile(join(cwd, clip), webm, { encoding: 'base64', flag: 'wx' })
}

export async function checkMedia({ page, mobile, tid, until, step, relay }) {
  step('verify both detected gallery items belong to the steered terminal')
  await until(() => page.evaluate(async ({ tid, names }) => {
    const { useMediaStore } = await import('/src/store/media-store.ts')
    const { items } = useMediaStore.getState()
    return names.every((name) => items.some((item) =>
      item.terminalId === tid && item.path.endsWith('\\' + name)))
  }, { tid, names: [screen, clip] }))

  const dialog = mobile.getByRole('dialog')
  const open = mobile.getByRole('button', { name: /^Open media/ })
  step('show a small preview made by the desktop and leave the video alone')
  assert.equal(relay.largeFrames, 0)
  await button(mobile, 'Show session controls').click()
  await open.click()
  const thumb = button(dialog, screen).locator('img')
  await thumb.waitFor()
  await until(() => thumb.evaluate(img => img.currentSrc.startsWith('blob:') &&
    img.naturalWidth === 384 && img.naturalHeight === 320))
  assert.equal(await button(dialog, clip).locator('img').count(), 0)
  assert(relay.largeFrames <= 1)
  step('request a multi-chunk screenshot and decode the assembled blob')
  await button(dialog, screen).click()
  const image = dialog.getByAltText(screen, { exact: true })
  await image.waitFor()
  assert(await image.evaluate(async (img) => {
    let timer
    try {
      await Promise.race([
        img.decode(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error('image decode timeout')), 10000)
        }),
      ])
      return img.currentSrc.startsWith('blob:') && img.naturalWidth === 384 && img.naturalHeight === 320
    } finally {
      clearTimeout(timer)
    }
  }))
  assert(relay.largeFrames >= 2)
  step('navigate between decoded gallery items in both directions')
  const video = dialog.locator('video[controls]')
  await button(dialog, 'Previous media').click()
  await video.waitFor()
  await button(dialog, 'Next media').click()
  await image.waitFor()
  await button(dialog, 'Close media').click()
  await image.waitFor({ state: 'detached' })

  step('open the matching inline chat link')
  await button(mobile, 'Show session controls').click()
  await button(mobile, 'Chat').click()
  const link = button(mobile.locator('.thread'), 'Offline clip')
  await link.scrollIntoViewIfNeeded()
  await link.click()
  await video.waitFor()
  await button(dialog, 'Close media').click()
  step('verify video playback before losing the connection')
  await button(mobile, 'Show session controls').click()
  await button(mobile, 'Live output').click()
  await button(mobile, 'Show session controls').click()
  await open.click()
  await button(dialog, clip).click()
  await video.waitFor()
  // A locator timeout only bounds element lookup. Bound play() in the page too.
  await video.evaluate(async (el) => {
    el.muted = true
    let timer
    try {
      await Promise.race([
        el.play(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error('video playback timeout')), 10000)
        }),
      ])
    } catch (error) {
      el.pause()
      throw error
    } finally {
      clearTimeout(timer)
    }
  })
  await until(() => video.evaluate((el) => {
    if (el.error) throw Error('video playback failed')
    return el.currentSrc.startsWith('blob:') &&
      el.videoWidth === 160 && el.videoHeight === 96 && el.currentTime > 0
  }))
  return video
}

export async function checkInlineImage(mobile, step, agent) {
  step('decode the inline ' + agent + ' screenshot and open its original')
  const tile = mobile.locator('.thread .media-inline button[aria-description="Preview offline-screen.png"]')
  await tile.scrollIntoViewIfNeeded()
  await tile.locator('img').evaluate(img => img.decode())
  await tile.click()
  const dialog = mobile.getByRole('dialog')
  const image = dialog.getByAltText(screen, { exact: true })
  assert.deepEqual(await image.evaluate(async img => {
    await img.decode()
    return [img.naturalWidth, img.naturalHeight]
  }), [384, 320])
  await button(dialog, 'Close media').click()
  await dialog.waitFor({ state: 'hidden' })
}
