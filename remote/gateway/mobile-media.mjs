import assert from 'node:assert/strict'
import { inventory } from './mobile-fixture.mjs'

const screen = { id: 'media1', name: 'shot.png', kind: 'image', shownAt: 12 }
const movie = { id: 'media2', name: 'clip.mov', kind: 'video', shownAt: 10 }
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
    await button(page, 'Preview shot.png').click()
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
    const preview = button(page, 'Preview shot.png')
    await preview.waitFor()
    const changed = structuredClone(snapshot)
    const [other, current] = changed.workspaces[0].panes
    other.media = [{ ...screen, id: 'media3', name: 'other.png' }]
    current.media.push({ ...screen, id: 'media4' })
    await f.push(changed)
    await button(page, 'Open media, 3 new of 3').waitFor()
    assert.equal(await page.locator('.answer button, .answer a').count(), 0)
    assert.equal(reads(f).length, 0)
  }, { snapshot })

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
