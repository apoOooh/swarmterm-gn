import assert from 'node:assert/strict'
import { inventory } from './mobile-fixture.mjs'

const button = (page, name) => page.getByRole('button', { name, exact: true })
const writes = f => f.requests.filter(q => q.op !== 'watch' && q.op !== 'command.list' && q.op !== 'thread.get')
const notes = { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('local') }
function supported() {
  const snapshot = inventory()
  Object.assign(snapshot.workspaces[0].panes[1], { files: true, slash: 'ready' })
  return { snapshot }
}

async function open({ page }) {
  await page.setViewportSize({ width: 320, height: 446 })
  await page.getByText('Remote access', { exact: true }).tap()
  await page.getByText('All tests passed.').waitFor()
  return page.locator('.composer textarea')
}

function pasteImage(field, text) {
  return field.evaluate(async (el, text) => {
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d')
    context.fillStyle = '#283456'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.fillStyle = '#83e2ba'
    for (let i = 1; i < 6; i++) context.fillRect(100, i * 22, i * 17, 10)
    const png = await new Promise(resolve => canvas.toBlob(resolve))
    const data = new DataTransfer()
    if (text) data.setData('text/plain', text)
    data.items.add(new File([png], 'screen.png', { type: 'image/png' }))
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: data })
    return el.dispatchEvent(event)
  }, text)
}

export function registerFiles(mobile) {
  mobile('live output keeps Earlier output visible when pausing above attached files and PC drafts', async f => {
    const { page } = f
    f.content = (_, data) => data.output ? { ...data, olderOutput: 123, output: 'Loading…\n'.repeat(70) } : data
    const field = await open(f)
    await page.setViewportSize({ width: 320, height: 360 })
    await pasteImage(field)
    await pasteImage(field)
    Object.assign(f.snapshot.workspaces[0].panes[1], {
      draft: { id: 'existing' }, anyway: { id: 'pending', own: true, pinned: true },
    })
    await f.push(f.snapshot)
    await button(page, 'Send PC draft').waitFor()
    await button(page, 'Show session controls').tap()
    await button(page, 'Live output').tap()
    const earlier = button(page, 'Earlier output')
    await earlier.press('Shift')
    await page.locator('.dialog-pages .latest').waitFor()
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.ok(await earlier.evaluate(el => {
      const box = el.getBoundingClientRect()
      const area = el.closest('.thread').getBoundingClientRect()
      return document.activeElement === el && box.top >= area.top - 1 && box.bottom <= area.bottom + 1 &&
        document.querySelector('.composer').getBoundingClientRect().bottom <= innerHeight + 1
    }))
  }, supported())
  mobile('file composer returns keyboard focus when draft controls disappear', async f => {
    const { page } = f
    const field = await open(f)
    const focused = async item => assert.ok(await item.evaluate(el => el === document.activeElement))
    const files = button(page, 'Attachments and references')
    await files.tap()
    await button(page, 'Choose files').waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('.file-picker').count(), 0)
    await focused(files)
    await button(page, 'Slash commands').press('Enter')
    await page.keyboard.press('Escape')
    await focused(field)
    assert.equal(await field.inputValue(), '/')
    assert.equal(await page.locator('.slash-options').count(), 0)
    await field.fill('')
    await button(page, 'Collapse editor').press('Enter')
    await focused(field)
    await button(page, 'Reply to this message').press('Enter')
    await button(page, 'Cancel reply').press('Enter')
    await focused(field)
    await pasteImage(field)
    await button(page, 'Preview screen.png').press('Enter')
    await button(page, 'Draw').press('Enter')
    await page.waitForFunction(() => document.querySelector('.draw-stage canvas')?.style.width)
    await page.locator('.draw-stage canvas').click()
    await page.locator('.draw-apply:enabled').waitFor()
    const apply = button(page, 'Apply')
    await apply.focus()
    await page.keyboard.press('Escape')
    await focused(button(page, 'Keep editing'))
    await page.keyboard.press('Enter')
    await focused(button(page, 'Cancel drawing'))
    await page.keyboard.press('Escape')
    await button(page, 'Discard').press('Enter')
    await focused(button(page, 'Draw'))
    await page.keyboard.press('Escape')
    await focused(button(page, 'Preview screen.png'))
    await button(page, 'Remove screen.png').press('Enter')
    await focused(button(page, 'Attachments and references'))
    assert.deepEqual(writes(f), [])
  }, supported())
  mobile('drawing pinch zooms without ink and keeps marks aligned when panned and reset', async f => {
    const { page } = f
    await pasteImage(await open(f))
    await page.setViewportSize({ width: 390, height: 800 })
    await button(page, 'Preview screen.png').tap()
    await button(page, 'Draw').tap()
    const editor = page.getByRole('dialog', { name: 'Annotate image' })
    const canvas = editor.locator('canvas')
    await page.waitForFunction(() => document.querySelector('.draw-stage canvas')?.style.width)
    const box = await canvas.boundingBox()
    const x = box.x + box.width / 2, y = box.y + box.height / 2
    if (page.context().browser().browserType().name() === 'chromium') {
      const session = await page.context().newCDPSession(page)
      const gesture = (type, ...points) => session.send('Input.dispatchTouchEvent', {
        type, touchPoints: points.map((dx, id) => ({ id, x: x + dx, y })),
      })
      await gesture('touchStart', -35)
      await gesture('touchMove', -30)
      await gesture('touchStart', -30, 30)
      await gesture('touchMove', -60, 60)
      await gesture('touchMove', -80, 80)
      await gesture('touchMove', -40, 120)
      await gesture('touchEnd')
      await session.detach()
      await page.waitForFunction(() => document.querySelector('.draw-stage canvas').getBoundingClientRect().width > 650)
      const zoomed = await canvas.boundingBox()
      assert.ok(zoomed.x + zoomed.width / 2 > x + 20)
      assert.ok(await button(editor, 'Apply').isDisabled())
      assert.ok(await button(editor, 'Undo').isDisabled())
      await button(editor, 'Fit drawing').tap()
    }
    await button(editor, 'Zoom in').tap()
    await button(editor, 'Zoom in').tap()
    await button(editor, 'Pan image').tap()
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 50, y, { steps: 4 })
    await page.mouse.up()
    assert.ok(await button(editor, 'Apply').isDisabled())
    await button(editor, 'Pen').tap()
    const shifted = await canvas.boundingBox()
    assert.ok(Math.abs(shifted.x + shifted.width / 2 - x - 50) < 2)
    await page.touchscreen.tap(x + 50, y)
    await button(editor, 'Zoom out').tap()
    await button(editor, 'Fit drawing').tap()
    await page.waitForFunction(() => {
      const c = document.querySelector('.draw-stage canvas')
      return c.getContext('2d').getImageData(c.width / 2, c.height / 2, 1, 1).data[0] > 180
    })
    assert.equal(await button(editor, 'Fit drawing').textContent(), '100%')
    await button(editor, 'Apply').tap()
    const img = button(page, 'Preview screen (marked).png').locator('img')
    assert.ok(await img.evaluate(async image => {
      await image.decode()
      const ctx = document.createElement('canvas').getContext('2d')
      ctx.drawImage(image, 0, 0)
      return ctx.getImageData(150, 75, 1, 1).data[0] > 120
    }))
  }, supported())

  mobile('drawing on a draft screenshot survives rotation and replaces only the draft image', async f => {
    const { page } = f
    const field = await open(f)
    await field.fill('Keep this text')
    await pasteImage(field)
    await button(page, 'Preview screen.png').tap()
    await button(page, 'Draw').tap()
    const editor = page.getByRole('dialog', { name: 'Annotate image' })
    const canvas = editor.locator('canvas')
    await page.waitForFunction(() => document.querySelector('.draw-stage canvas')?.style.width)
    assert.ok(await editor.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight))
    await button(editor, 'Green').tap()
    await editor.getByRole('slider').fill('12')
    const box = await canvas.boundingBox()
    const x = box.x + box.width / 2, y = box.y + box.height / 2
    if (page.context().browser().browserType().name() === 'chromium') {
      const touch = await page.context().newCDPSession(page)
      for (const [type, dx] of [['touchStart', -54], ['touchMove', 0], ['touchMove', 54], ['touchEnd', 0]])
        await touch.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: x + dx, y }] })
      await touch.detach()
    } else await page.touchscreen.tap(x, y)
    // Wait for the synthetic touch sequence to commit and paint before starting another gesture.
    await page.waitForFunction(() => {
      const c = document.querySelector('.draw-stage canvas')
      return c.getContext('2d').getImageData(c.width / 2, c.height / 2, 1, 1).data[1] === 197 &&
        !document.querySelector('.draw-apply').disabled
    })
    await button(editor, 'Clear drawing').tap()
    await editor.locator('button:disabled').filter({ hasText: 'Apply' }).waitFor()
    await button(editor, 'Undo').tap()
    await page.setViewportSize({ width: 700, height: 320 })
    assert.ok(await editor.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight))
    await button(editor, 'Apply').tap()
    const marked = button(page, 'Preview screen (marked).png')
    await marked.waitFor()
    const pixel = await marked.locator('img').evaluate(async img => {
      await img.decode()
      const canvas = document.createElement('canvas')
      const ctx = canvas.getContext('2d')
      ctx.drawImage(img, 0, 0)
      return [...ctx.getImageData(150, 75, 1, 1).data]
    })
    assert.deepEqual(pixel, [34, 197, 94, 255])
    assert.equal(await field.inputValue(), 'Keep this text')
    assert.equal(await page.locator('.attachment-chip').count(), 1)
    assert.deepEqual(writes(f), [])
  }, supported())


  mobile('drawing keeps shapes through a temporary phone disconnect', async f => {
    const { page } = f
    await pasteImage(await open(f))
    await button(page, 'Preview screen.png').tap()
    await button(page, 'Draw').tap()
    const editor = page.getByRole('dialog', { name: 'Annotate image' })
    await page.waitForFunction(() => document.querySelector('.draw-stage canvas')?.style.width)
    const box = await editor.locator('canvas').boundingBox()
    for (const tool of ['Highlighter', 'Rectangle', 'Ellipse', 'Line']) {
      await button(editor, tool).tap()
      if (tool === 'Rectangle') await button(editor, 'Fill').tap()
      await page.mouse.move(box.x + 20, box.y + 20)
      await page.mouse.down()
      await page.mouse.move(box.x + 90, box.y + 90, { steps: 4 })
      await page.mouse.up()
    }
    f.disconnect()
    await page.locator('.composer').waitFor({ state: 'detached' })
    await editor.locator('button:disabled').filter({ hasText: 'Apply' }).waitFor()
    assert.ok(await button(editor, 'Download marked copy').isEnabled())
    await button(editor, 'Apply').tap()
    await button(page, 'Preview screen (marked).png').waitFor()
    assert.deepEqual(writes(f), [])
  }, supported())

  mobile('drawing survives a changed generation without attaching to the replacement', async f => {
    const { page } = f
    await pasteImage(await open(f))
    await button(page, 'Preview screen.png').tap()
    await button(page, 'Draw').tap()
    const editor = page.getByRole('dialog', { name: 'Annotate image' })
    await page.waitForFunction(() => document.querySelector('.draw-stage canvas')?.style.width)
    await editor.locator('canvas').tap()
    await editor.locator('button:enabled').filter({ hasText: 'Apply' }).waitFor()
    f.snapshot.workspaces[0].panes[1].generation = 'replacement'
    await f.push(f.snapshot)
    await editor.locator('button:disabled').filter({ hasText: 'Apply' }).waitFor()
    assert.ok(await button(editor, 'Download marked copy').isEnabled())
    await button(editor, 'Cancel drawing').tap()
    await button(editor, 'Discard').tap()
    await editor.waitFor({ state: 'detached' })
    assert.deepEqual(writes(f), [])
  }, supported())

  mobile('file composer leaves mixed clipboard text to native paste', async f => {
    const field = await open(f)
    for (const draft of ['check', '/diff']) {
      await field.fill(draft)
      // Synthetic paste has no browser default. A true dispatch result
      // verifies the textarea is free to insert the clipboard text.
      assert.equal(await pasteImage(field, 'cell A\tcell B'), true)
      assert.equal(await f.page.locator('.attachments').count(), 0)
    }
  }, supported())

  mobile('file composer recovers a pasted screenshot after generation rotation during upload', async f => {
    const { page } = f
    const field = await open(f)
    await pasteImage(field)
    const request = Promise.withResolvers()
    f.respond = q => {
      if (q.op !== 'attachment.upload') return {}
      request.resolve(q)
    }
    await button(page, 'Send').tap()
    const chunk = await request.promise
    f.snapshot.workspaces[0].panes[1].generation = 'replacement'
    await f.push(f.snapshot)
    await f.push({ id: chunk.id, handle: 'old' })
    await page.locator('.previous summary').tap()
    const link = page.getByRole('link', { name: 'Save screen.png' })
    assert.equal(await link.getAttribute('download', { timeout: 3000 }), 'screen.png')
    await link.locator('img').evaluate(img => img.decode())
    const download = page.waitForEvent('download')
    await link.tap()
    const saved = await download
    const bytes = []
    for await (const part of await saved.createReadStream()) bytes.push(part)
    assert.equal(Buffer.concat(bytes).toString('base64'), chunk.data)
    assert.equal(await page.locator('.attachments').count(), 0)
    assert.deepEqual(writes(f).map(q => q.op), ['attachment.upload'])
  }, supported())

  mobile('file composer references at the caret by touch and keyboard', async f => {
    const { page } = f
    const field = await open(f)
    f.respond = q => ({ matches: [
      { path: 'src/ui', directory: true }, { path: 'src/Message field.tsx', directory: false },
    ] })
    await field.fill('See @src next')
    await field.press('End')
    for (let i = 0; i < 5; i++) await field.press('ArrowLeft')
    const folder = button(page, 'src/ui')
    await folder.waitFor()
    assert.equal(writes(f).at(-1).text, 'src')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 320))
    if (process.env.FILES_SCREENSHOT) await page.screenshot({ path: process.env.FILES_SCREENSHOT })
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    assert.equal(await field.inputValue(), 'See @"src/Message field.tsx" next')
    await field.fill('@')
    await folder.tap()
    assert.equal(await field.inputValue(), '@src/ui ')
    await button(page, 'Attachments and references').tap()
    await button(page, 'Reference project file').tap()
    await folder.waitFor()
    await page.keyboard.press('Escape')
    await folder.waitFor({ state: 'detached' })
    assert.ok(writes(f).every(q => q.op === 'file.search'))
  }, supported())

  mobile('file composer stages screenshots and files locally until Send', async f => {
    const { page } = f
    const field = await open(f)
    await button(page, 'Attachments and references').tap()
    const choosing = page.waitForEvent('filechooser')
    await button(page, 'Choose files').tap()
    await (await choosing).setFiles([notes, { ...notes, name: 'log.txt' }])
    await button(page, 'Remove log.txt').tap()
    await pasteImage(field)
    await page.locator('.attachments img').evaluate(img => img.decode())
    await button(page, 'Preview screen.png').tap()
    const preview = page.getByRole('dialog', { name: 'Attachment preview' })
    await preview.locator('img').evaluate(img => img.decode())
    await button(preview, 'Actual size').tap()
    await button(preview, 'Fit image').tap()
    await button(preview, 'Close').tap()
    await field.fill('Compare the screenshot and notes')
    await page.setViewportSize({ width: 320, height: 360 })
    // A fixed chat can leave the document element with no in-flow height.
    // Wait for the compact layout and check the actual sending control.
    const compactSend = page.locator('html.short-viewport .composer').getByRole('button', { name: 'Send', exact: true })
    await compactSend.waitFor()
    assert.ok(await compactSend.evaluate(el => {
      const box = el.getBoundingClientRect()
      return box.bottom <= innerHeight && box.top >= 0 && box.right <= innerWidth && box.left >= 0 &&
        el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    }))
    if (process.env.ATTACHED_SCREENSHOT) await page.screenshot({ path: process.env.ATTACHED_SCREENSHOT })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 320))
    await field.fill('/diff')
    const send = button(page, 'Send')
    assert.ok(await send.isDisabled())
    await field.fill('')
    assert.deepEqual(writes(f), [])
    f.respond = q => q.op === 'attachment.upload' ? { handle: q.name + '-id' } : {}
    await send.tap()
    await page.locator('.attachments').waitFor({ state: 'detached' })
    // The draft clears before the first upload. Wait for the actual receipt.
    await page.locator('.thread').getByLabel('Sent to pane', { exact: true }).waitFor()
    const requests = writes(f)
    assert.deepEqual(requests.map(q => q.op), ['attachment.upload', 'attachment.upload', 'prompt.send'])
    assert.equal(requests[0].data, notes.buffer.toString('base64'))
    assert.equal(requests[2].text, '')
    assert.deepEqual(requests[2].attachments, ['notes.txt-id', 'screen.png-id'])
    const bubble = page.locator('.thread .user').filter({ hasText: 'screen.png' })
    await button(bubble, 'Preview screen.png').tap()
    await preview.locator('img').evaluate(img => img.decode())
    await f.push({ id: 'content', target: 'w/p', generation: 'g1', page: {
      found: true, messages: [
        { role: 'assistant', text: 'All tests passed.', key: '2' },
        { role: 'user', text: '"C:/Temp/swarmterm-phone-a/attachment.txt" "C:/Temp/swarmterm-phone-b/attachment.png"', key: '3' },
      ],
    } })
    await bubble.getByLabel('In conversation').waitFor()
    await button(preview, 'Close').tap()
    await button(bubble, 'Preview screen.png').tap()
    await preview.locator('img').evaluate(img => img.decode())
    await button(preview, 'Close').tap()
    if (process.env.SENT_SCREENSHOT) await page.screenshot({ path: process.env.SENT_SCREENSHOT })
    assert.equal(await bubble.locator('a[download="notes.txt"]').count(), 1)
    assert.equal(writes(f).length, 3)
  }, supported())

  mobile('file composer asks for clipboard images only on tap and handles denial', async f => {
    const { page } = f
    await open(f)
    await page.evaluate(() => {
      window.reads = 0
      Object.defineProperty(navigator, 'clipboard', { value: { read: async () => {
        if (++window.reads === 1) throw Error('denied')
        return [{ types: ['image/png'], getType: () => new Blob(['fake image']) }]
      } } })
    })
    const clip = button(page, 'Attachments and references')
    const paste = button(page, 'Paste screenshot')
    await clip.tap()
    assert.equal(await page.evaluate(() => window.reads), 0)
    await paste.tap()
    await page.getByText(/Clipboard access unavailable/).waitFor()
    await button(page, 'Choose screenshot').waitFor()
    await paste.tap()
    await button(page, 'Remove screenshot.png').waitFor()
    assert.deepEqual(writes(f), [])
  }, supported())

  mobile('a confirmed Codex image keeps one preview and two checks, while a typed placeholder stays separate', async f => {
    const { page } = f
    const field = await open(f)
    const handle = 'a'.repeat(64)
    await pasteImage(field)
    f.respond = q => q.op === 'attachment.upload' ? { handle } : { note: 'Sent to pane' }
    await button(page, 'Send').tap()
    const thread = page.locator('.thread')
    await thread.getByLabel('Sent to pane').waitFor()
    const anchor = { role: 'assistant', text: 'All tests passed.', key: '2' }
    const image = { role: 'user', text: '[Image #1]', key: '3', at: new Date().toISOString() }
    const push = (...rows) => f.push({ id: 'content', target: 'w/p', generation: 'g1',
      page: { found: true, messages: [anchor, ...rows] } })
    const typed = { ...image, at: new Date(Date.now() - 60000).toISOString() }
    await push(typed)
    await thread.getByText('[Image #1]', { exact: true }).waitFor()
    assert.equal(await thread.getByLabel('In conversation').count(), 0)
    await push(typed, { ...image, key: '4', codexImage: true, imageReceipt: handle })
    await thread.getByLabel('In conversation').waitFor()
    assert.equal(await thread.locator('.user[data-message^="outgoing-"]').count(), 0)
    assert.equal(await thread.locator('.user img').count(), 1)
    assert.equal(await thread.locator('.user[data-message="4"] img').count(), 1)
    assert.equal(await thread.getByText('[Image #1]', { exact: true }).count(), 1)
    assert.deepEqual(writes(f).map(q => q.op), ['attachment.upload', 'prompt.send'])
  }, supported())

  mobile('an image-only receipt leaves the CLI queue without a matching transcript or resend', async f => {
    const { page } = f
    const field = await open(f)
    const pane = f.snapshot.workspaces[0].panes[1]
    await pasteImage(field)
    f.respond = q => q.op === 'attachment.upload' ? { handle: 'image' } : { queued: true, queuedId: 'original' }
    await button(page, 'Send').tap()
    const thread = page.locator('.thread')
    await thread.getByLabel('Queued in CLI').waitFor()
    pane.cliQueue = { id: 'original', count: 1 }
    await f.push(f.snapshot)
    await page.getByText('1 queued in the CLI').waitFor()
    await thread.getByLabel('Queued in CLI').waitFor()
    delete pane.cliQueue
    await f.push(f.snapshot)
    await thread.getByLabel('Sent to pane').waitFor()
    assert.equal(await thread.getByLabel('In conversation').count(), 0)
    assert.equal(await thread.getByLabel('Queued in CLI').count(), 0)
    await f.push({ id: 'content', target: 'w/p', generation: 'g1', page: {
      found: true, messages: [{ role: 'assistant', text: 'A later reply', key: 'later', at: new Date(Date.now() + 60000).toISOString() }],
    } })
    await thread.getByText('A later reply').waitFor()
    const content = await thread.innerText()
    assert.ok(content.includes('You') && content.indexOf('You') < content.indexOf('A later reply'))
    assert.deepEqual(writes(f).map(q => q.op), ['attachment.upload', 'prompt.send'])
  }, supported())

  mobile('file composer keeps Codex interrupt, attachments and Send reachable in a narrow chat', async f => {
    const { page } = f
    const field = await open(f)
    const pane = f.snapshot.workspaces[0].panes[1]
    Object.assign(pane, { status: 'blocked', input: 'message', action: 'current' })
    await f.push(f.snapshot)
    await page.getByText('Send a message', { exact: true }).waitFor()
    await field.tap()
    // At 320 px all five controls must have separate touch targets, even
    // before typing dismisses the shortcut to slash commands.
    const controls = ['Attachments and references', 'Slash commands', 'Interrupt agent', 'Collapse editor', 'Send']
    let right = 0
    for (const name of controls) {
      const box = await button(page, name).boundingBox()
      assert.ok(box && box.width >= 44 && box.height >= 44 && box.x >= right && box.x + box.width <= 320, name)
      right = box.x + box.width
    }
    await field.fill('Keep this draft')
    await pasteImage(field)
    f.respond = q => q.op === 'attachment.upload' ? { handle: 'image' } : { note: 'Action received' }
    await button(page, 'Interrupt agent').tap()
    const dialog = page.getByRole('dialog', { name: 'Interrupt agent?' })
    await dialog.waitFor()
    assert.deepEqual(writes(f), [])
    await button(dialog, 'Interrupt').tap()
    await page.getByText('Action received').waitFor()
    assert.equal(await field.inputValue(), 'Keep this draft')
    await button(page, 'Send').tap()
    await page.locator('.thread').getByLabel('Sent to pane', { exact: true }).waitFor()
    assert.deepEqual(writes(f).map(q => q.op), ['agent.interrupt', 'attachment.upload', 'prompt.send'])
    assert.equal(writes(f)[0].action, 'current')
    assert.equal(writes(f)[2].text, 'Keep this draft')
    assert.deepEqual(writes(f)[2].attachments, ['image'])
  }, supported())

  mobile('file composer keeps a screenshot during a wait and sends in Live only with a message field', async f => {
    const { page } = f
    const field = await open(f)
    const pane = f.snapshot.workspaces[0].panes[1]
    await button(page, 'Show session controls').tap()
    await button(page, 'Live output').tap()
    await page.getByText('12 passed').waitFor()
    await field.fill('See screenshot')
    await pasteImage(field)
    Object.assign(pane, { status: 'blocked', action: 'waiting', input: 'wait' })
    await f.push(f.snapshot)
    await page.getByText('Messages wait until this is answered').waitFor()
    await button(page, 'Attachments and references').tap()
    await button(page, 'Choose screenshot').waitFor()
    await button(page, 'Attachments and references').tap()
    const send = button(page, 'Send')
    assert.ok(await send.isDisabled())
    Object.assign(pane, { question: 'Approve changes?', action: 'approval' })
    await f.push(f.snapshot)
    await button(page, 'Confirm highlighted answer').waitFor()
    assert.ok(await send.isDisabled())
    assert.equal(await button(page, 'Interrupt agent').count(), 0)
    await button(page, 'Remove screen.png').waitFor()
    Object.assign(pane, { input: 'message', question: undefined, action: 'active' })
    await f.push(f.snapshot)
    await button(page, 'Interrupt agent').waitFor()
    await page.locator('.attachments [role=status]').filter({ hasText: '1 file ready' }).waitFor()
    assert.deepEqual(writes(f), [])
    assert.equal(await field.inputValue(), 'See screenshot')
    f.respond = q => q.op === 'attachment.upload' ? { handle: 'image' } : { note: 'Message delivered' }
    await send.tap()
    await page.getByText('Message delivered').waitFor()
    assert.deepEqual(writes(f).map(q => q.op), ['attachment.upload', 'prompt.send'])
    assert.equal(writes(f)[1].action, 'active')
    assert.deepEqual(writes(f)[1].attachments, ['image'])
  }, supported())

  mobile('file composer keeps the phone picker alive through status changes', async f => {
    const { page } = f
    await open(f)
    await button(page, 'Attachments and references').tap()
    const choosing = page.waitForEvent('filechooser')
    await button(page, 'Choose screenshot').tap()
    const chooser = await choosing
    assert.equal(await chooser.element().getAttribute('accept'), 'image/*')
    const pane = f.snapshot.workspaces[0].panes[1]
    Object.assign(pane, { status: 'blocked', input: 'wait', action: 'later' })
    await f.push(f.snapshot)
    await page.getByText('Messages wait until this is answered').waitFor()
    await chooser.setFiles({ name: 'capture.png', mimeType: 'image/png', buffer: notes.buffer })
    await button(page, 'Remove capture.png').waitFor()
    assert.deepEqual(writes(f), [])
    Object.assign(pane, { status: 'unknown', input: 'message', action: undefined })
    await f.push(f.snapshot)
    await page.locator('.attachments [role=status]').filter({ hasText: '1 file ready' }).waitFor()
  }, supported())

  mobile('file composer keeps local files through a picker disconnect', async f => {
    const { page } = f
    await open(f)
    await button(page, 'Attachments and references').tap()
    const choosing = page.waitForEvent('filechooser')
    await button(page, 'Choose files').tap()
    const chooser = await choosing
    f.disconnect()
    await page.locator('.composer').waitFor({ state: 'detached' })
    await chooser.setFiles(notes)
    await button(page, 'Remove notes.txt').waitFor()
    assert.deepEqual(writes(f), [])
    await button(page, 'Attachments and references').tap()
    const next = page.waitForEvent('filechooser')
    await button(page, 'Choose files').tap()
    const late = await next
    await page.setViewportSize({ width: 390, height: 844 })
    await button(page, 'Show session controls').click()
    await button(page, 'Back to workspaces').click()
    await late.setFiles({ ...notes, name: 'late.txt' })
    await page.getByText('The draft changed. Choose the files again.').waitFor()
    await page.getByText('Remote access', { exact: true }).tap()
    await button(page, 'Remove notes.txt').waitFor()
    assert.equal(await button(page, 'Remove late.txt').count(), 0)
  }, supported())

  for (const phase of ['attachment.upload', 'prompt.send']) {
    mobile('file composer disconnect during ' + phase, async f => {
      const { page } = f
      const field = await open(f)
      await field.fill('Review this screenshot')
      await pasteImage(field)
      const pending = Promise.withResolvers()
      f.respond = q => {
        if (q.op === phase) {
          pending.resolve()
          return // Disconnect before acknowledging this request.
        }
        return q.op === 'attachment.upload' ? { handle: 'image' } : {}
      }
      await button(page, 'Send').tap()
      await pending.promise
      await page.locator('.thread').getByLabel(phase === 'attachment.upload' ? 'Uploading' : 'Sending', { exact: true }).waitFor()
      assert.equal(await field.inputValue(), '')
      assert.equal(await button(page, 'Remove screen.png').count(), 0)
      f.disconnect()
      await page.locator('.composer').waitFor({ state: 'detached' })
      await button(page, 'Remove screen.png').waitFor()
      assert.equal(await field.inputValue(), 'Review this screenshot')
      const submitted = phase === 'prompt.send'
      assert.equal(await page.getByText(/^Send unconfirmed/).count(), Number(submitted))
      assert.equal(await page.getByLabel('Delivery unknown', { exact: true }).count(), Number(submitted))
      assert.equal(await page.getByLabel('Uploading', { exact: true }).count(), 0)
      assert.deepEqual(writes(f).map(q => q.op), submitted
        ? ['attachment.upload', 'prompt.send'] : ['attachment.upload'])
    }, supported())
  }

  mobile('file composer stops an upload when the pane blocks and never retries', async f => {
    const { page } = f
    const field = await open(f)
    const pane = f.snapshot.workspaces[0].panes[1]
    await field.fill('review')
    await button(page, 'Attachments and references').tap()
    const choosing = page.waitForEvent('filechooser')
    await button(page, 'Choose files').tap()
    await (await choosing).setFiles(notes)
    const request = Promise.withResolvers()
    f.respond = q => {
      if (q.op === 'thread.get') return {}
      request.resolve(q)
    }
    const send = button(page, 'Send')
    await send.tap()
    const chunk = await request.promise
    Object.assign(pane, { status: 'blocked', input: 'wait', action: 'later' })
    await f.push(f.snapshot)
    await f.push({ id: chunk.id, handle: 'old' })
    await page.getByText(/^Not sent\. The input changed/).waitFor()
    assert.ok(await send.isDisabled())
    Object.assign(pane, { status: 'idle', input: undefined, action: undefined })
    await f.push(f.snapshot)
    await button(page, 'Remove notes.txt').tap()
    f.respond = () => ({})
    await send.tap()
    await page.waitForFunction(() => document.querySelector('.composer textarea').value === '')
    assert.deepEqual(writes(f).map(q => q.op), ['attachment.upload', 'prompt.send'])
    assert.equal(writes(f)[1].attachments, undefined)
  }, supported())
}
