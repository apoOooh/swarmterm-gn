import assert from 'node:assert/strict'
import { inventory, pendingChat } from './mobile-fixture.mjs'

const button = (page, name) => page.getByRole('button', { name, exact: true })
const SMALL = 64 * 1024, LARGE = 192 * 1024

function withMedia(...media) {
  const snapshot = inventory()
  snapshot.workspaces[0].panes[1].media = media
  return snapshot
}
function withoutHistory() {
  const snapshot = inventory()
  snapshot.workspaces[0].panes[1].history = false
  return snapshot
}
const shot = { id: 'media1', name: 'shot.png', kind: 'image', shownAt: 12, bytes: 9_000_000, small: true }
const clip = { id: 'media2', name: 'clip.webm', kind: 'video', shownAt: 10, bytes: 9_000_000, small: true }
const media = (f) => f.requests.filter((q) => q.op.startsWith('media.'))

async function gallery({ page }, count) {
  await page.getByText('Remote access', { exact: true }).click()
  await button(page, 'Show session controls').click()
  await page.locator('.assistant').waitFor()
  await button(page, `Open media, ${count} new of ${count}`).click()
  return page.getByRole('dialog')
}
const picture = (page, type) => page.evaluate((type) =>
  document.createElement('canvas').toDataURL(type).split(',')[1], type)

export function registerData(mobile) {
  mobile('fresh Codex opens in Chat and keeps the draft as history becomes available', async (f) => {
    const { page } = f
    const pane = f.snapshot.workspaces[0].panes[1]
    f.content = (q, data) => q.text === 'live' ? data
      : { ...data, page: { found: false, absent: true, truncated: false, messages: [] } }
    await page.getByText('Remote access', { exact: true }).click()
    await pendingChat(f, 'p')
    assert.equal(await page.getByText('12 passed').count(), 0)
    const field = page.getByLabel('Message codex')
    await field.fill('Written before the session had an ID')
    // The PC keeps the generation when it first learns the session ID.
    pane.history = true
    await f.push(f.snapshot)
    await page.getByText('No messages yet.', { exact: true }).waitFor({ timeout: 4000 })
    assert.equal(await page.getByText(/History unavailable|Session changed/).count(), 0)
    assert.equal(await field.inputValue(), 'Written before the session had an ID')
    assert.equal(await page.locator('.previous').count(), 0)
    await f.push({ id: 'content', target: 'w/p', generation: 'g1',
      page: { found: true, truncated: false, messages: [{ role: 'user', text: 'First message', key: '1' }] } })
    await page.getByText('First message').waitFor()
    assert.equal(await page.getByText('No messages yet.').count(), 0)
  }, { snapshot: withoutHistory() })

  mobile('data loads small previews only and never a video or an original unasked', async (f) => {
    const { page } = f
    const webp = await picture(page, 'image/webp')
    f.respond = (q) => q.op === 'media.thumb' ? { thumb: { mime: 'image/webp', data: webp } } : { error: 'Unavailable' }
    const dialog = await gallery(f, 2)
    await button(dialog, shot.name).locator('img').evaluate((el) => el.decode())
    await page.waitForTimeout(300)
    const target = { workspaceId: 'w', paneId: 'p', generation: 'g1', mediaId: shot.id }
    assert.deepEqual(media(f).map(({ id, ...q }) => q), [{ op: 'media.thumb', ...target }])
    assert.equal(await dialog.locator('.media-retry').count(), 0)
  }, { snapshot: withMedia(shot, clip) })

  mobile('data does not load large originals of an older PC unasked', async (f) => {
    const { small: _, ...old } = shot
    f.snapshot = withMedia(old)
    await f.push(f.snapshot)
    const dialog = await gallery(f, 1)
    await button(dialog, shot.name).waitFor()
    await f.page.waitForTimeout(300)
    assert.deepEqual(media(f), [])
  })

  for (const [link, ms, lengths] of [['fast', 0, [SMALL, LARGE]], ['slow', 2000, [SMALL, SMALL]]]) {
    mobile('data starts with small chunks of an original and uses large ones only on a fast link: ' + link, async (f) => {
      const { page } = f
      const png = Buffer.from(await picture(page, 'image/png'), 'base64')
      const bytes = Buffer.concat([png, Buffer.alloc(SMALL + LARGE)])
      f.snapshot = withMedia({ ...shot, bytes: bytes.length })
      await f.push(f.snapshot)
      f.respond = (q) => q.op === 'media.thumb' ? { error: 'Unavailable' } : { chunk: {
        mime: 'image/png', size: bytes.length, version: '10:' + bytes.length + ':' + 'a'.repeat(64),
        data: bytes.subarray(q.offset, q.offset + q.length).toString('base64'),
      } }
      const dialog = await gallery(f, 1)
      await button(dialog, 'Retry preview of shot.png').waitFor()
      // Every look at the clock takes this long, however busy the test PC is.
      await page.evaluate((ms) => {
        let now = performance.now()
        performance.now = () => (now += ms)
      }, ms)
      await button(dialog, shot.name).click()
      await dialog.getByAltText(shot.name).evaluate((el) => el.decode())
      const chunks = media(f).filter((q) => q.op === 'media.read')
      let offset = 0
      for (const q of chunks) {
        assert.equal(q.offset, offset)
        offset += q.length
      }
      assert.deepEqual(chunks.map((q) => q.length).slice(0, 2), lengths)
      assert.equal(chunks.length, link === 'fast' ? 3 : 5)
    })
  }

  mobile('data fails only the preview that the PC refused', async (f) => {
    const webp = await picture(f.page, 'image/webp')
    f.respond = (q) => q.mediaId === shot.id && media(f).length === 1
      ? { error: 'Unavailable' } : { thumb: { mime: 'image/webp', data: webp } }
    const dialog = await gallery(f, 2)
    await button(dialog, 'other.png').locator('img').waitFor()
    await button(dialog, 'Retry preview of shot.png').click()
    await button(dialog, shot.name).locator('img').waitFor()
    assert.equal(f.connections, 1)
  }, { snapshot: withMedia(shot, { ...shot, id: 'media3', name: 'other.png', shownAt: 9 }) })

  mobile('data says why recent sessions are missing instead of showing an empty list', async (f) => {
    const { page } = f
    const note = '2 sessions are not listed. Open them on your PC.'
    f.respond = (q) => q.op === 'session.list' ? { recent: [], note } : {}
    await page.getByRole('button', { name: /^Recent sessions for SwarmTerm GN / }).click()
    await page.getByText(note, { exact: true }).waitFor()
    assert.equal(await page.getByText('No inactive sessions found.').count(), 0)
  })
}
