import assert from 'node:assert/strict'
import { inventory } from './mobile-fixture.mjs'

const button = (page, name) => page.getByRole('button', { name, exact: true })

export function registerPolish(mobile) {
  const snapshot = inventory()
  snapshot.launch = [{ agent: 'codex', accounts: [{ id: 'c0', name: 'Default' }] }]
  snapshot.workspaces[0].name = 'SwarmTerm GN'
  snapshot.workspaces[0].panes[1].media = [{ id: 'media1', name: 'shot.png', kind: 'image', shownAt: 12 }]

  mobile('narrow workspace keeps the title together and the focused name clear of the footer', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    const title = button(page, 'SwarmTerm GN')
    assert.equal(await title.getAttribute('aria-description'), '2 panes')
    assert.ok(await title.locator('span').first().evaluate((el) => el.offsetHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1))
    for (const target of await page.locator('.card button, .card summary').all()) {
      if (!await target.isVisible()) continue
      const box = await target.boundingBox()
      assert.ok(box.width >= 44 && box.height >= 44)
    }
    await button(page, 'New workspace').tap()
    const field = page.getByLabel('Workspace name')
    await field.fill('App redesign')
    await page.evaluate(() => {
      Object.defineProperty(visualViewport, 'height', { value: 304 })
      visualViewport.dispatchEvent(new Event('resize'))
    })
    assert.ok(await field.evaluate((el) => {
      const area = el.closest('.create-fields').getBoundingClientRect()
      const box = el.getBoundingClientRect()
      return document.activeElement === el && box.top >= area.top && box.bottom <= area.bottom &&
        box.left >= area.left && box.right <= area.right
    }))
    const input = await field.boundingBox()
    const footer = await page.locator('.create-actions').boundingBox()
    assert.ok(input.y + input.height + 6 <= footer.y && footer.y + footer.height <= 304)
  }, { snapshot })

  mobile('actual size pans a single decoded screenshot inside the narrow media dialog', async (f) => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 640 })
    const data = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 1200
      canvas.height = 900
      return canvas.toDataURL().split(',')[1]
    })
    const size = Buffer.from(data, 'base64').length
    f.respond = () => ({ chunk: { mime: 'image/png', data, size, version: '10:' + size + ':' + 'a'.repeat(64) } })
    await page.getByText('Remote access', { exact: true }).click()
    await button(page, 'Open media, 1 new of 1').click()
    await button(page, 'shot.png').click()
    const img = page.getByAltText('shot.png')
    await img.evaluate((el) => el.decode())
    const url = await img.getAttribute('src')
    await button(page, 'Actual size').click()
    const frame = page.getByRole('region', { name: 'Image preview' })
    assert.equal((await img.boundingBox()).width, 1200)
    assert.ok(await frame.evaluate((el) => document.activeElement === el && el.scrollHeight > el.clientHeight))
    await page.keyboard.press('ArrowRight')
    await page.waitForFunction(() => document.querySelector('.media-frame')?.scrollLeft > 0)
    assert.ok(await page.getByRole('dialog').evaluate((el) =>
      el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight))
    await button(page, 'Fit image').click()
    assert.ok((await img.boundingBox()).width < 320)
    assert.equal(await img.getAttribute('src'), url)
    assert.equal(f.requests.filter((q) => q.op === 'media.read').length, 1)
    await button(page, 'All media').click()
    await button(page, 'Close media').click()
  }, { snapshot })
}
