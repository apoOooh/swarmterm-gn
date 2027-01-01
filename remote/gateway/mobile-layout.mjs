import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { history, inventory } from './mobile-fixture.mjs'
import { standalone } from './mobile-pwa.mjs'

const button = (page, name) => page.getByRole('button', { name, exact: true })
async function open(page) {
  await page.getByText('Remote access', { exact: true }).tap()
  await page.getByText('All tests passed.').waitFor()
}

async function resize(page, width, height) {
  await page.setViewportSize({ width, height })
  await page.waitForFunction(h => document.documentElement.style.getPropertyValue('--height') === h + 'px', height)
}

// Never scroll the locator into view for this check. The highlighted line
// must already fit both its own scroller and the surrounding panel.
async function selectedVisible(page, selector, text) {
  await page.waitForFunction(({ selector, text }) => {
    const box = document.querySelector(selector)
    const selected = box?.querySelector('.question-selected')
    if (!selected || selected.textContent !== text || box.scrollHeight <= box.clientHeight) return false
    const line = selected.getBoundingClientRect()
    return [box, box.closest('.input-context, .confirm-content')].every(el => {
      const bounds = el.getBoundingClientRect()
      return line.height > 0 && line.top >= bounds.top - 1 && line.bottom <= bounds.bottom + 1
    })
  }, { selector, text })
}

// Measurements use real nested controls, including the scrollable phone panel.
// An element fitting the document can still extend beyond its own scrollport.
export function registerLayout(mobile) {
  mobile('installed Android paints the gesture inset without moving chat controls under it', async ({ page }) => {
    if (page.context().browser().browserType().name() !== 'chromium') return
    const cdp = await page.context().newCDPSession(page)
    await open(page)
    assert.match(await page.locator('meta[name=viewport]').getAttribute('content'), /viewport-fit=cover/)
    const field = page.locator('.composer textarea')
    await field.fill('Please verify the latest changes.')
    await button(page, 'Send').tap()
    await page.locator('.thread').getByLabel('Sent to pane').waitFor()
    for (const [width, height, top, bottom] of [
      [555, 828, 0, 15], [320, 568, 24, 34], [412, 915, 36, 24], [844, 390, 0, 21], [640, 320, 0, 16],
    ]) {
      await page.setViewportSize({ width, height })
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top, bottom } })
      await page.waitForFunction(h => document.querySelector('.composer').getBoundingClientRect().bottom === h, height)
      const shots = process.env.REMOTE_BAR_SHOTS
      if (shots) await page.screenshot({ path: shots + '/gesture-' + width + '.png', animations: 'disabled' })
      assert.ok(await page.evaluate(({ top, bottom }) => {
        const footer = document.querySelector('.composer')
        const send = footer.querySelector('button[aria-label=Send]')
        const box = send.getBoundingClientRect()
        const theme = document.querySelector('meta[name=theme-color]').content
        const rect = footer.getBoundingClientRect()
        return document.querySelector('.session-heading b').getBoundingClientRect().top >= top &&
          theme === getComputedStyle(footer).getPropertyValue('--panel').trim() &&
          getComputedStyle(footer).backgroundColor === 'rgb(21, 26, 34)' &&
          document.elementFromPoint(innerWidth / 2, innerHeight - 1) === footer &&
          parseFloat(getComputedStyle(footer, '::before').bottom) > bottom &&
          box.bottom <= rect.bottom - bottom && send.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
      }, { top, bottom }), String(width))
    }
  }, { beforePair: async page => {
    await standalone(page)
    await page.addInitScript(() => Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Linux; Android 15)' }))
  } })

  mobile('chat bars clear system insets after send and keyboard dismissal', async f => {
    const { page } = f
    if (page.context().browser().browserType().name() !== 'chromium') return
    const cdp = await page.context().newCDPSession(page)
    await page.setViewportSize({ width: 555, height: 828 })
    await open(page)
    const field = page.locator('.composer textarea')
    await field.fill('Please verify the latest changes.')
    await button(page, 'Send').tap()
    await page.locator('.thread').getByLabel('Sent to pane').waitFor()
    Object.assign(f.snapshot.workspaces[0].panes[1], { status: 'working', action: 'steer' })
    await f.push(f.snapshot)
    await button(page, 'Interrupt agent').waitFor()
    const shots = process.env.REMOTE_BAR_SHOTS
    for (const [width, height, top, bottom] of [
      [555, 828, 0, 15], [320, 568, 24, 34], [412, 915, 36, 24], [844, 390, 0, 21], [640, 320, 0, 16],
    ]) {
      await page.setViewportSize({ width, height })
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top, bottom } })
      await page.evaluate(({ top, bottom }) => {
        for (const [side, size] of Object.entries({ top, bottom })) {
          const bar = document.getElementById('system-' + side) ?? document.body.appendChild(document.createElement('div'))
          bar.id = 'system-' + side
          bar.style.cssText = 'position:fixed;z-index:9999;left:0;right:0;background:#eee;' + side + ':0;height:' + size + 'px'
        }
      }, { top, bottom })
      for (const extra of [0, bottom]) {
        // At keyboard dismissal the visual viewport can still describe a
        // taller area than the layout viewport for a frame.
        await page.evaluate(extra => {
          Object.defineProperty(visualViewport, 'height', { configurable: true, value: innerHeight + extra })
          visualViewport.dispatchEvent(new Event('resize'))
        }, extra)
        if (shots) await page.screenshot({ path: shots + '/chat-' + width + '-' + extra + '.png', animations: 'disabled' })
        const bounds = await page.evaluate(() => {
          const footer = document.querySelector('.composer')
          const title = document.querySelector('.session-heading b').getBoundingClientRect()
          const controls = [...footer.querySelectorAll('button,textarea')].map(n => n.getBoundingClientRect()).filter(r => r.height)
          const pill = footer.getBoundingClientRect().bottom - parseFloat(getComputedStyle(footer, '::before').bottom)
          return { title: title.top, controls: Math.max(...controls.map(r => r.bottom)), pill }
        })
        assert.ok(bounds.title >= top && bounds.controls <= height - bottom && bounds.pill < height - bottom,
          JSON.stringify({ width, height, top, bottom, extra, ...bounds }))
        await page.evaluate(() => { delete visualViewport.height })
      }
    }
  })

  mobile('chat header follows the visible viewport through keyboard movement and rotation', async ({ page }) => {
    await open(page)
    const field = page.locator('.composer textarea')
    let inset = 0
    const fit = async (top, height, event) => {
      await page.evaluate(({ top, height, event }) => {
        Object.defineProperties(visualViewport, {
          height: { configurable: true, value: height },
          offsetTop: { configurable: true, value: top },
        })
        const target = event === 'pageshow' ? window : event === 'visibilitychange' ? document : visualViewport
        target.dispatchEvent(new Event(event))
      }, { top, height, event })
      const boxes = await page.evaluate(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect()
        return [rect('.session-bar').top, rect('.session-heading b').top, rect('.composer').bottom]
      })
      assert.ok(Math.abs(boxes[0] - top) <= 1 && boxes[1] >= top + inset &&
        Math.abs(boxes[2] - top - height) <= 1, JSON.stringify({ top, height, boxes }))
    }
    for (const [width, height] of [
      [280, 568], [320, 680], [360, 740], [390, 844], [412, 915], [430, 932],
      [440, 780], [441, 781], [555, 814], [640, 320], [844, 390], [959, 460], [960, 461],
    ]) {
      await page.evaluate(() => { delete visualViewport.height; delete visualViewport.offsetTop })
      await resize(page, width, height)
      inset = width > height ? 0 : Math.round(height * 0.045)
      await page.evaluate(px => document.documentElement.style.setProperty('--inset-top', px + 'px'), inset)
      await field.fill('Keep this draft')
      await fit(0, height - 122, 'resize')
      await fit(15.5, height - 122, 'scroll')
      await fit(37, height - 122, 'scroll')
      await fit(19, height - 98, 'pageshow')
      await fit(0, height, 'visibilitychange')
      // Pinching should move the magnified view freely without resizing the app.
      await page.evaluate(() => {
        Object.defineProperty(visualViewport, 'scale', { configurable: true, value: 2 })
        Object.defineProperty(visualViewport, 'offsetTop', { configurable: true, value: 74 })
        Object.defineProperty(visualViewport, 'height', { configurable: true, value: innerHeight / 2 })
        visualViewport.dispatchEvent(new Event('resize'))
        visualViewport.dispatchEvent(new Event('scroll'))
        delete visualViewport.scale
      })
      const root = await page.locator('#root').boundingBox()
      assert.ok(Math.abs(root.y) <= 1 && Math.abs(root.height - height) <= 1)
      await field.blur()
      await fit(0, height, 'resize')
      await page.evaluate(() => {
        const spacer = document.createElement('div')
        spacer.id = 'scroll-probe'
        spacer.style.height = '100px'
        document.body.append(spacer)
        window.scrollTo(0, 15)
      })
      await fit(0, height, 'scroll')
      await page.evaluate(() => { document.getElementById('scroll-probe').remove(); window.scrollTo(0, 0) })
      assert.equal(await field.inputValue(), 'Keep this draft')
    }
  })

  for (const hasTouch of [true, false]) {
    mobile('collapsed workspace distinguishes selection from focus, touch ' + hasTouch, async ({ page }) => {
      const activate = element => hasTouch ? element.tap() : element.click()
      await activate(page.getByText('Remote access', { exact: true }))
      await page.getByText('All tests passed.').waitFor()
      await activate(button(page, 'Switch panes'))
      const drawer = page.getByRole('dialog', { name: 'Switch panes' })
      const toggle = drawer.locator('.workspace-head h2 button').first()
      await activate(toggle)
      const current = drawer.locator('.card[data-current]')
      await current.waitFor()
      if (!hasTouch) await toggle.hover()
      assert.ok(await current.evaluate(card => {
        const button = card.querySelector('h2 button')
        const style = getComputedStyle(button)
        return style.borderColor === 'rgba(0, 0, 0, 0)' &&
          getComputedStyle(card).borderColor !== getComputedStyle(card.querySelector('.workspace-name')).color
      }))
      await toggle.press('Tab')
      await page.keyboard.press('Shift+Tab')
      assert.ok(await toggle.evaluate(el => el === document.activeElement && getComputedStyle(el).outlineStyle === 'solid'))
    }, { hasTouch })
  }

  mobile('chat timestamps default off, follow local time, survive reload and reset', async ({ page }) => {
    await open(page)
    const stamps = page.locator('.thread .message-time:visible')
    assert.equal(await stamps.count(), 0)
    const settings = async () => {
      await button(page, 'Switch panes').tap()
      await button(page.locator('.drawer-heading'), 'Settings').tap()
      return page.getByLabel('Show message timestamps')
    }
    const back = async () => {
      await button(page, 'Close settings').tap()
      await button(page, 'Close pane switcher').tap()
    }
    const option = await settings()
    assert.equal(await option.isChecked(), false)
    await option.check()
    await back()
    const expected = await page.evaluate(() => new Intl.DateTimeFormat(undefined, {
      hour: '2-digit', minute: '2-digit',
    }).format(new Date('2026-12-30T09:08:00Z')))
    for (const width of [555, 320, 280]) {
      await resize(page, width, 700)
      assert.deepEqual(await stamps.allTextContents(), [expected, expected])
      assert.ok(await stamps.evaluateAll(els => els.every(el => {
        const label = el.parentElement
        const rect = el.getBoundingClientRect()
        const text = label.closest('.user') ? 'You' : 'Claude Code'
        return label.textContent.startsWith(text) && rect.left > label.getBoundingClientRect().left &&
          rect.right <= label.getBoundingClientRect().right + 1 && el.dateTime === '2026-12-30T09:08:00.000Z' &&
          label.scrollWidth <= label.clientWidth + 1
      })))
      if (process.env.REMOTE_TIME_SHOTS) await page.screenshot({path: process.env.REMOTE_TIME_SHOTS + '/' + width + '.png'})
    }
    await page.reload()
    await open(page)
    await stamps.first().waitFor()
    assert.ok(await (await settings()).isChecked())
    await button(page, 'Reset display preferences').tap()
    await back()
    assert.equal(await stamps.count(), 0)
  }, {
    snapshot: (() => {
      const snapshot = inventory()
      snapshot.workspaces[0].panes[1].agent = 'claude-code'
      return snapshot
    })(),
    content(q, data) {
      data.page.messages[0].at = '2026-12-30T09:08:00Z'
      data.page.messages[1].at = '2026-12-30T11:08:00+02:00'
      data.page.messages.push({ role: 'assistant', key: '3', text: 'No timestamp' },
        { role: 'user', key: '4', text: 'Invalid timestamp', at: 'invalid' })
      return data
    },
  })

  mobile('layout keeps Settings version centered and title free of a focus ring', async ({ page }) => {
    const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
    await button(page, 'Settings').tap()
    const heading = page.locator('.rs-head h2')
    const label = page.locator('.rs-version')
    assert.deepEqual(await label.locator('span').allTextContents(), ['Web v' + version, 'Desktop unknown'])
    for (const [width, height] of [[555, 814], [320, 640], [280, 540], [844, 390]]) {
      await resize(page, width, height)
      await page.getByRole('tabpanel', { name: 'General' }).evaluate(el => { el.scrollTop = el.scrollHeight })
      assert.equal(await heading.evaluate(el => getComputedStyle(el).outlineStyle), 'none')
      assert.ok(await label.evaluate(el => {
        const rect = el.getBoundingClientRect()
        const frame = el.parentElement.getBoundingClientRect()
        return Math.abs(rect.left + rect.right - frame.left - frame.right) < 2 &&
          rect.top >= 0 && rect.bottom <= innerHeight && el.scrollWidth <= el.clientWidth + 1 &&
          rect.left >= el.previousElementSibling.getBoundingClientRect().right &&
          rect.right <= el.nextElementSibling.getBoundingClientRect().left
      }))
      if (process.env.REMOTE_HEADER_SHOTS) await page.screenshot({path: process.env.REMOTE_HEADER_SHOTS + '/' + width + '.png'})
    }
    await heading.focus()
    await page.keyboard.press('Tab')
    assert.ok(await button(page, 'Close settings').evaluate(el =>
      document.activeElement === el && getComputedStyle(el).outlineStyle !== 'none'))
  })
  mobile('Settings shows the connected desktop build independently of the web build', async f => {
    const { page } = f
    await button(page, 'Settings').tap()
    const label = page.locator('.rs-version span').last()
    await label.getByText('Desktop v1.23.45').waitFor()
    for (const desktopVersion of [undefined, 'invalid', '2.0.0']) {
      await f.push({ ...f.snapshot, desktopVersion })
      await label.getByText(desktopVersion === '2.0.0' ? 'Desktop v2.0.0' : 'Desktop unknown').waitFor()
    }
    await button(page, 'Close settings').tap()
    await page.getByTitle('Back to PCs').tap()
    await button(page, 'Settings').tap()
    await label.getByText('Desktop offline').waitFor()
  }, { snapshot: { ...inventory(), desktopVersion: '1.23.45' } })

  for (const tasksAvailable of [false, true]) {
    mobile('drawer header groups controls without auto-focusing Settings, tasks ' + tasksAvailable, async ({ page }) => {
      await open(page)
      await button(page, 'Switch panes').tap()
      const header = page.locator('.drawer-heading')
      const settings = button(header, 'Settings')
      await header.waitFor()
      await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.animationName === 'reveal-panes').map(a => a.finished)))
      const capture = async key => {
        if (process.env.REMOTE_DRAWER_SHOTS) await header.screenshot({
          path: process.env.REMOTE_DRAWER_SHOTS + '/' + tasksAvailable + '-' + key + '.png',
        })
      }
      assert.ok(await header.locator('h2').evaluate(el =>
        document.activeElement === el && getComputedStyle(el).outlineStyle === 'none'))
      for (const width of [555, 390, 360, 320, 280]) {
        await resize(page, width, 700)
        const buttons = header.getByRole('button')
        assert.equal(await buttons.count(), tasksAvailable ? 3 : 2)
        if (tasksAvailable) {
          const surface = el => {
            const style = getComputedStyle(el)
            return [style.backgroundColor, style.borderRadius, el.getBoundingClientRect().height]
          }
          assert.deepEqual(await button(header, 'Tasks').evaluate(surface), await settings.evaluate(surface))
        }
        assert.ok(await header.evaluate(el => {
          const bounds = el.getBoundingClientRect()
          const title = el.querySelector('h2').getBoundingClientRect()
          const boxes = Array.from(el.querySelectorAll('button'), b => b.getBoundingClientRect())
          return el.scrollWidth <= el.clientWidth && boxes.every((r, i) =>
            r.width >= 44 && r.height >= 44 && r.right <= bounds.right &&
            (i ? r.left - boxes[i - 1].right >= 4 && r.left - boxes[i - 1].right <= 7
              : r.left >= title.right + 4 || r.top >= title.bottom))
        }))
        await capture(width + '-initial')
        for (let i = 0; i < await buttons.count(); i++) {
          await page.keyboard.press('Tab')
          assert.ok(await buttons.nth(i).evaluate(el =>
            document.activeElement === el && getComputedStyle(el).outlineStyle !== 'none'))
          await capture(width + '-' + i)
        }
        await header.locator('h2').focus()
      }
      await settings.tap()
      await button(page, 'Close settings').tap()
      assert.ok(await settings.evaluate(el => !el.matches(':focus-visible')))
      await capture('return')
    }, { snapshot: { ...inventory(), tasksAvailable } })
  }

  mobile('layout restores keyboard focus after nested settings, search and manual key review', async f => {
    const { page } = f
    await open(page)
    const focused = async item => assert.ok(await item.evaluate(el => el === document.activeElement))
    const drawer = page.getByRole('dialog', { name: 'Switch panes' })
    await button(page, 'Switch panes').press('Enter')
    await button(drawer, 'Settings').press('Enter')
    await button(page, 'Close settings').waitFor()
    await page.keyboard.press('Escape')
    await focused(button(drawer, 'Settings'))
    await page.keyboard.press('Escape')
    await focused(button(page, 'Switch panes'))
    const more = button(page, 'More session actions')
    await more.press('Enter')
    const sheet = page.getByRole('dialog', { name: 'Session actions' })
    await button(sheet, 'Settings').press('Enter')
    await button(page, 'Close settings').waitFor()
    await page.keyboard.press('Escape')
    await focused(button(sheet, 'Settings'))
    await button(page, 'Search in chat').press('Enter')
    await focused(page.getByLabel('Search messages'))
    await page.keyboard.press('Escape')
    await focused(more)
    f.respond = () => ({ output: 'Choose an option', manualView: 'menu1' })
    await more.press('Enter')
    await button(page, 'Answer').press('Enter')
    const answer = page.getByRole('dialog', { name: 'Answer prompt' })
    await answer.getByText('Choose an option').waitFor()
    await button(answer, 'Enter').press('Enter')
    await focused(button(answer, 'Cancel'))
    await page.keyboard.press('Enter')
    await focused(button(answer, 'Enter'))
    assert.ok(!f.requests.some(q => q.op === 'menu.key'))
  })

  mobile('layout keeps photo and remove targets inside the strip across phone widths', async f => {
    const { page, snapshot } = f
    snapshot.workspaces[0].panes[1].files = true
    await f.push(snapshot)
    await open(page)
    const png = await page.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1])
    await resize(page, 320, 360)
    for (const count of [1, 2, 3, 4]) {
      await button(page, 'Attachments and references').tap()
      assert.ok(await page.locator('.file-picker').evaluate(el => el.scrollHeight <= el.clientHeight))
      const chooser = page.waitForEvent('filechooser')
      await button(page, 'Choose screenshot').tap()
      await (await chooser).setFiles({
        name: 'Screenshot_20261230_105214_Samsung Internet_' + count + '.png',
        mimeType: 'image/png', buffer: Buffer.from(png, 'base64'),
      })
      const strip = page.locator('.attachments')
      await page.waitForFunction(n => document.querySelectorAll('.attachments img')[n - 1]?.naturalWidth, count)
      for (const width of [320, 390, 421, 555, 768]) {
        await resize(page, width, 812)
        const fit = await strip.evaluate(el => {
          const box = el.getBoundingClientRect()
          const buttons = [...el.querySelectorAll('button')].map(b => b.getBoundingClientRect())
          return {
            fits: el.scrollWidth <= el.clientWidth && buttons.every((r, i) =>
              r.width >= 44 && r.height >= 44 && r.right <= box.right - 8 &&
              r.left >= box.left + 8 && (!i || r.top >= buttons[i - 1].bottom + 3 ||
                r.left >= buttons[i - 1].right + 3)),
            count: buttons.length,
          }
        })
        assert.deepEqual(fit, { fits: true, count: count * 2 }, width + 'px')
      }
    }
  })

  mobile('layout distinguishes compact draft focus, keyboard controls and touch', async f => {
    const { page } = f
    await open(page)
    const editor = page.locator('.composer textarea')
    const send = button(page, 'Send')
    await editor.tap()
    const draft = 'A long line of text in a draft. '.repeat(5) + '\nSecond line'
    await editor.fill(draft)
    assert.ok(await editor.evaluate(el => getComputedStyle(el).outlineWidth === '1px'))
    await page.keyboard.press('Tab')
    assert.ok(await button(page, 'Collapse editor').evaluate(el =>
      el.matches(':focus-visible') && parseInt(getComputedStyle(el).outlineOffset) <= -2))
    await button(page, 'Collapse editor').tap()
    assert.ok(await editor.evaluate(el => {
      const style = getComputedStyle(el)
      return style.outlineStyle === 'none' && parseInt(style.lineHeight) === el.clientHeight &&
        style.overflow === 'hidden'
    }))
    assert.equal(await editor.inputValue(), draft)
    await editor.tap()
    await send.tap()
    await page.waitForFunction(() => !document.querySelector('.composer textarea').value)
    assert.ok(await editor.evaluate(el => getComputedStyle(el).outlineStyle === 'none'))
    await resize(page, 390, 428)
    assert.ok(await editor.evaluate(el => {
      const field = el.getBoundingClientRect()
      const send = el.closest('footer').querySelector('.primary').getBoundingClientRect()
      return field.height === 44 && field.top === send.top && send.left - field.right >= 4
    }))
  })

  mobile('layout marks an offline PC and distinguishes browser access from revocation at 320px', async ({ page }) => {
    await resize(page, 320, 640)
    await page.route('**/api/devices', route => route.fulfill({ json: [
      { id: 'a'.repeat(64), online: false, seen: Date.now() },
    ] }))
    await page.goto(new URL(page.url()).origin)
    const pc = page.locator('.device')
    await pc.getByText(/^Offline/).waitFor()
    assert.match(await pc.innerText(), /Last seen/)
    assert.ok(await button(pc, 'Connect').isDisabled())
    await pc.getByText('Manage access').tap()
    await button(pc, 'Unpair browser').waitFor()
    await button(pc, 'Revoke PC').waitFor()
    assert.ok(await pc.evaluate(el => el.scrollWidth <= el.clientWidth))
  })

  mobile('layout explains an empty directory and removes unavailable create options for a saved workspace', async f => {
    const { page, snapshot } = f
    await f.push({ ...snapshot, workspaces: [] })
    await page.getByText(/^Open a workspace on your PC/).waitFor()
    assert.equal(await page.getByRole('searchbox').count(), 0)
    assert.ok(await button(page, 'New session').isDisabled())
    assert.ok(await button(page, 'New workspace').isDisabled())
    await f.push({ ...snapshot, workspaces: [{ id: 'old', name: 'Archive', saved: true, panes: [] }] })
    await button(page, 'Restore workspace').waitFor()
    const heading = await button(page, 'Archive').boundingBox()
    const restore = await button(page, 'Restore workspace').boundingBox()
    assert.ok(heading?.width > 100 && restore.y >= heading.y + heading.height - 1)
    assert.ok(await button(page, 'New session').isDisabled())
    assert.ok(await button(page, 'New workspace').isDisabled())
    await button(page, 'Restore workspace').tap()
    await page.getByRole('dialog', { name: 'Restore workspace?' }).waitFor()
  })

  mobile('layout reveals invalid names above the footer and requires a fresh choice after pool refusal', async f => {
    const { page, snapshot } = f
    await resize(page, 320, 352)
    snapshot.launch = [{ agent: 'codex', accounts: [{ id: 'a', name: 'Work' }],
      pools: { keys: { a: 'key' }, pools: [{ id: 'pool', name: 'Rotation', revision: 'v1', threshold: 90,
        whenExhausted: 'resume', members: [{ account: 'a', state: 'available' }] }] } }]
    await f.push(snapshot)
    await button(page, 'New workspace').tap()
    const dialog = page.getByRole('dialog')
    const name = dialog.getByLabel('Workspace name')
    await name.fill('bad/path')
    await dialog.getByRole('alert').waitFor()
    assert.ok(await name.evaluate(input => {
      const area = input.closest('.create-fields').getBoundingClientRect()
      const warning = document.getElementById(input.getAttribute('aria-describedby')).getBoundingClientRect()
      return input.getBoundingClientRect().top >= area.top && warning.bottom <= area.bottom + 1
    }))
    await name.fill('Next')
    const pool = dialog.getByRole('button', { name: /^Pool: Rotation/ })
    await pool.tap()
    f.respond = () => ({ error: 'Pool unavailable.' })
    await button(dialog, 'Create workspace').tap()
    await dialog.getByText('Pool unavailable.').waitFor()
    assert.ok(await button(dialog, 'Create workspace').isDisabled())
    assert.equal(await dialog.locator('.create-accounts [aria-pressed=true]').count(), 0)
    await button(dialog, 'Work').tap()
    assert.ok(await button(dialog, 'Create workspace').isEnabled())
    assert.equal(f.requests.filter(q => q.op === 'workspace.create').length, 1)
  })

  mobile('layout offers one resume progress message and direct recovery for an unknown result', async f => {
    const { page } = f
    const reply = Promise.withResolvers()
    f.respond = q => {
      if (q.op === 'session.list') return { recent: [{ id: 'previous', name: 'Older chat', agent: 'codex', updatedAtMs: 42 }] }
      if (q.op === 'session.resume') return reply.promise
      return history('Preview', 'preview')
    }
    await page.getByRole('button', { name: /^Recent sessions for SwarmTerm GN / }).tap()
    const search = page.getByLabel('Search recent sessions')
    await search.fill('missing')
    await page.getByText('No matching sessions.').waitFor()
    await button(page, 'Clear search').tap()
    assert.equal(await search.inputValue(), '')
    await page.getByText('Older chat', { exact: true }).tap()
    await button(page, 'Refresh list').waitFor()
    await button(page, 'Resume on PC').tap()
    await button(page.getByRole('dialog'), 'Resume on PC').tap()
    await page.getByText('You can go back while you wait.').waitFor()
    assert.ok(await button(page, 'Back to recent sessions').isEnabled())
    assert.equal(await page.getByText('Waiting for PC…').count(), 0)
    reply.resolve({ error: 'Offline' })
    await button(page, 'Return to open sessions').tap()
    await page.getByRole('heading', { name: 'Workspaces' }).waitFor()
    await page.getByText(/Resume unconfirmed/).waitFor()
    assert.equal(f.requests.filter(q => q.op === 'session.resume').length, 1)
  })

  mobile('layout follows a late answer in the question and its confirmation after resizing', async f => {
    const { page, snapshot } = f
    const selected = '❯ 8. Review changes'
    const question = ['Which option?', ...Array.from({ length: 7 }, (_, i) =>
      '  ' + (i + 1) + '. Another option\n     Details of this choice'), selected, '  9. Skip'].join('\n')
    Object.assign(snapshot.workspaces[0].panes[1], { status: 'blocked', action: 'choice', input: 'wait', question })
    await f.push(snapshot)
    await open(page)
    await resize(page, 320, 400)
    await selectedVisible(page, '.question pre', selected)
    await button(page, 'Confirm highlighted answer').tap()
    await selectedVisible(page, '#confirm-choice', selected)
    await resize(page, 480, 320)
    await selectedVisible(page, '#confirm-choice', selected)
    assert.ok(await page.locator('#confirm-detail').evaluate(el =>
      el.getBoundingClientRect().top + 16 <= el.closest('.confirm-content').getBoundingClientRect().bottom))
    assert.equal(await page.locator('#confirm-choice').textContent(), question)
    await button(page, 'Cancel').tap()
    assert.ok(!f.requests.some(q => q.op === 'agent.answer'))
  })

  mobile('layout preserves a selected menu entry above the final 60 screen rows', async f => {
    const { page, snapshot } = f
    const selected = '› 1. Review changes'
    const output = ['Choose an action', selected, ...Array.from({ length: 72 }, (_, i) =>
      '  ' + (i + 2) + '. Another choice'), 'Enter to confirm · Esc to cancel'].join('\n')
    Object.assign(snapshot.workspaces[0].panes[1], { menu: { id: 'm1', view: 'v1', confirm: true } })
    f.respond = q => q.op === 'pane.read' ? { output } : {}
    await f.push(snapshot)
    await open(page)
    await resize(page, 320, 400)
    await button(page, 'Open menu').tap()
    await button(page, 'Enter').tap()
    await selectedVisible(page, '.confirm-content pre', selected)
    assert.equal(await page.locator('.confirm-content pre').textContent(), output)
    await button(page, 'Cancel').tap()
    assert.ok(!f.requests.some(q => q.op === 'menu.key'))
  })

  mobile('layout keeps held menu instructions and keys together with live output at narrow widths', async f => {
    const { page, snapshot } = f
    Object.assign(snapshot.workspaces[0].panes[1], {
      status: 'blocked', action: 'turn', input: 'wait', menu: { id: 'm1', view: 'v1', confirm: true, held: 'dialog' },
    })
    await f.push(snapshot)
    await open(page)
    await button(page, 'Show screen').tap()
    await button(page, 'Enter').waitFor()
    for (const [width, height] of [[320, 600], [320, 400], [390, 844]]) {
      await resize(page, width, height)
      const metrics = await page.locator('.question-actions').evaluate(el => {
        const label = el.querySelector('small').getBoundingClientRect()
        const box = el.closest('.input-context').getBoundingClientRect()
        return {
          label: label.width,
          output: document.querySelector('.thread').clientHeight,
          keys: [...el.querySelectorAll('button')].map(button => button.getBoundingClientRect().toJSON()),
          visible: el.scrollWidth <= el.clientWidth && label.top >= box.top && label.bottom <= box.bottom,
          bottom: box.bottom,
        }
      })
      assert.ok(metrics.visible && metrics.label >= 180 && metrics.output >= 64, JSON.stringify(metrics))
      assert.equal(metrics.keys.length, 4)
      for (const key of metrics.keys) {
        assert.ok(key.height >= 44 && key.width >= 44 && key.bottom <= metrics.bottom + 1, JSON.stringify(key))
        assert.ok(key.left >= 0 && key.right <= width)
      }
    }
  })

  mobile('layout keeps room to read a landscape conversation above the focused composer', async f => {
    const { page, snapshot } = f
    await resize(page, 844, 390)
    Object.assign(snapshot.workspaces[0].panes[1], {
      agentTree: true, files: true, resumeHere: 'here',
      media: [{ id: 'frame', name: 'shot.png', kind: 'image', shownAt: 12 }],
    })
    f.respond = q => q.op === 'agent.tree'
      ? { agents: [{ id: 'a'.repeat(64), title: 'Review', state: 'running' }] } : {}
    await f.push(snapshot)
    await open(page)
    await page.locator('.agent-pill').waitFor()
    const field = page.locator('.composer textarea')
    await field.fill('Review the release notes')
    assert.ok(await page.locator('.thread').evaluate(el => el.clientHeight >= 96))
    assert.ok((await field.boundingBox()).height >= 44)
    const send = await button(page, 'Send').boundingBox()
    assert.ok(send.y + send.height <= 391)
  })

  mobile('layout keeps two staged files and their remove controls visible on a narrow phone', async f => {
    const { page, snapshot } = f
    await resize(page, 320, 360)
    snapshot.workspaces[0].panes[1].files = true
    await f.push(snapshot)
    await open(page)
    await button(page, 'Attachments and references').tap()
    const files = page.waitForEvent('filechooser')
    await button(page, 'Choose files').tap()
    await (await files).setFiles(['notes.txt', 'release-notes.txt'].map(name =>
      ({ name, mimeType: 'text/plain', buffer: Buffer.from('local') })))
    const strip = page.locator('.attachments')
    await strip.waitFor()
    assert.match(await strip.innerText(), /2 files/)
    assert.ok(await strip.evaluate(el => el.scrollWidth <= el.clientWidth))
    const actions = await strip.locator('button').evaluateAll(rows => rows.map(row => row.getBoundingClientRect().toJSON()))
    assert.equal(actions.length, 2)
    assert.ok(actions.every(key => key.height >= 44 && key.right <= 320))
  })

  mobile('layout keeps media navigation stable while loading, failing and displaying a preview', async f => {
    const { page, snapshot } = f
    // Exercise wider text metrics even on hosts with compact system fonts.
    await page.addStyleTag({ content: '.media-tools button { font-family: monospace; letter-spacing: .7px }' })
    const png = await page.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1])
    const size = Buffer.from(png, 'base64').length
    snapshot.workspaces[0].panes[1].media = [
      { id: 'm1', name: 'shot.png', kind: 'image', shownAt: 12 },
      { id: 'm2', name: 'clip.webm', kind: 'video', shownAt: 10 },
    ]
    await f.push(snapshot)
    const pending = Promise.withResolvers()
    f.respond = q => q.mediaId === 'm1'
      ? { chunk: { mime: 'image/png', data: png, size, version: '10:' + size + ':' + 'a'.repeat(64) } }
      : pending.promise
    await open(page)
    await button(page, 'Show session controls').tap()
    await page.locator('.media-open').tap()
    await button(page, 'shot.png').tap()
    await page.getByAltText('shot.png').evaluate(el => el.decode())
    const next = button(page, 'Next media')
    const before = await next.boundingBox()
    await next.tap()
    await page.locator('.media-preview progress').waitFor()
    const loading = await next.boundingBox()
    pending.resolve({ error: 'Unavailable' })
    await button(page, 'Retry').waitFor()
    const failed = await next.boundingBox()
    assert.ok([loading, failed].every(box => Math.abs(before.y - box.y) < 2), JSON.stringify({ before, loading, failed }))
  })

  mobile('layout contains usage and status in the account control and aligns blocked pool actions', async f => {
    const { page, snapshot } = f
    await resize(page, 320, 680)
    const pane = snapshot.workspaces[0].panes[1]
    pane.agent = 'claude-code'
    pane.account = { revision: 'r', current: 'a', canSwitch: true, pooled: true, pool: 'pool' }
    snapshot.launch = [{ agent: 'claude-code', usageAvailable: true, accounts: [
      { id: 'a', name: 'Work', usage: { at: Date.now(), fiveHour: { pct: 32 }, sevenDay: { pct: 67 } } },
      { id: 'b', name: 'Personal' },
    ], pools: { keys: { a: 'ka', b: 'kb' }, separateThresholds: true, pools: [
      { id: 'pool', revision: 'v1', name: 'Rotation', threshold: 90, weeklyThreshold: 95, whenExhausted: 'resume',
        members: [{ account: 'a', state: 'available' }, { account: 'b', state: 'unavailable', blocked: true }] },
    ] } }]
    await f.push(snapshot)
    await open(page)
    await button(page, 'Show session controls').tap()
    const bar = page.locator('.pane-account')
    const fits = () => bar.evaluate(el => {
      const box = el.getBoundingClientRect()
      return box.height >= 44 && [...el.children].filter(child => child.getClientRects().length).every(child => {
        const r = child.getBoundingClientRect()
        return r.left >= box.left && r.right <= box.right && child.scrollWidth <= child.clientWidth + 1
      })
    })
    await bar.waitFor()
    assert.ok(await fits())
    // Phones often use wider fonts than Windows. Windows has Verdana and the
    // CI runner DejaVu Sans; without either this repeats the check above.
    await page.evaluate(() => {
      const wide = new CSSStyleSheet()
      wide.replaceSync('* { font-family: Verdana, "DejaVu Sans" !important }')
      document.adoptedStyleSheets = [wide]
    })
    assert.ok(await fits())
    pane.account.rotation = { status: 'Waiting for idle', next: 'b', canSwitch: true, canSkip: true }
    await f.push(snapshot)
    await bar.getByText('Waiting for idle').waitFor()
    assert.ok(await fits())
    assert.match(await bar.innerText(), /Work/)
    await bar.press('Enter')
    await button(page, 'Close accounts').waitFor()
    await page.keyboard.press('Escape')
    await button(page, 'Close accounts').waitFor({ state: 'detached' })
    assert.ok(await bar.evaluate(el => document.activeElement === el))
    await bar.tap()
    await button(page, 'Edit Rotation').tap()
    const keys = await page.locator('.pool-editor li').last().locator('button:has(svg)').evaluateAll(rows =>
      rows.map(row => row.getBoundingClientRect().toJSON()))
    assert.equal(keys.length, 3)
    assert.ok(keys.every(key => key.width >= 44 && key.height >= 44 && key.top === keys[0].top))
    for (const key of [undefined, 'Enter', 'Space']) {
      const toggle = button(page, 'Delete')
      const keep = button(page, 'Keep')
      if (key) {
        await toggle.press(key)
        assert.ok(await keep.evaluate(el => document.activeElement === el))
        await page.keyboard.press(key)
        assert.ok(await toggle.evaluate(el => document.activeElement === el))
      } else {
        await toggle.tap()
        await keep.tap()
      }
      await button(page, 'Save pool').waitFor()
      assert.equal(await page.locator('.pool-actions [role=alert]').count(), 0)
      assert.ok(!f.requests.some(q => q.op === 'pool.save' || q.op === 'pool.delete'))
    }
    const threshold = page.getByLabel('Weekly threshold')
    await threshold.fill('0')
    await button(page, 'Save pool').tap()
    await page.locator('.pool-actions [role=alert]').waitFor()
    await resize(page, 740, 320)
    await threshold.focus()
    assert.ok(await threshold.evaluate(el => {
      const rect = el.getBoundingClientRect()
      return rect.bottom <= document.querySelector('.pool-actions').getBoundingClientRect().top + 1
    }))
    await resize(page, 320, 680)
    await button(page, 'Delete').press('Enter')
    assert.ok(await button(page, 'Keep').evaluate(el => document.activeElement === el))
    const confirm = await button(page, 'Delete pool').boundingBox()
    assert.ok(confirm.y >= 0 && confirm.y + confirm.height <= 680)
  })
}
