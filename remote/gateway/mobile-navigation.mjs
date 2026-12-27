import assert from 'node:assert/strict'
import { history, inventory } from './mobile-fixture.mjs'

const button = (page, name) => page.getByRole('button', { name, exact: true })
const item = (page, text) => page.getByText(text, { exact: true })
const overview = page => item(page, 'Remote access')
const answer = page => item(page, 'All tests passed.')
const field = page => page.getByLabel('Message codex')
const drawer = page => page.getByRole('dialog', { name: 'Switch panes' })
const switcher = page => button(page, 'Switch panes')

async function swipe(page, x, dx, dy, selector = '.thread') {
  await page.locator(selector).evaluate((node, { x, dx, dy }) => {
    const point = (clientX, clientY) => ({ clientX, clientY })
    const fire = (type, touches, changedTouches) => {
      const event = new Event(type, { bubbles: true })
      Object.assign(event, { touches, changedTouches })
      node.dispatchEvent(event)
    }
    fire('touchstart', [point(x, 120)], [])
    fire('touchend', [], [point(x + dx, 120 + dy)])
  }, { x, dx, dy })
}

export function registerNavigation(mobile) {
  mobile('quoted reply labels long excerpts and keeps draft on failed delivery', async f => {
    const {page}=f
    await overview(page).tap()
    await button(page,'Reply to this message').tap()
    await page.locator('.reply-preview b').getByText(/excerpt/).waitFor()
    await field(page).fill('Explain')
    await button(page,'Send').tap()
    await page.getByText('Delivery failed', {exact:false}).first().waitFor()
    await page.waitForFunction(()=>document.querySelector('.composer textarea')?.value==='Explain')
    assert.equal(await field(page).inputValue(),'Explain')
    await page.locator('.reply-preview').waitFor()
    const sent=f.requests.find(q=>q.op==='prompt.send')
    assert.ok(sent.text.length < 3200)
    assert.ok(sent.text.endsWith('My reply:\nExplain'))
    assert.ok(!sent.text.includes('\ufffd'))
  }, {content(q,data){
    data.page.messages[1].text='a'+'🙂'.repeat(2500)
    return data
  },respond:q=>q.op==='prompt.send'?{error:'Delivery failed',delivery:'unsent'}:{}})
  for (const agent of ['codex', 'claude-code']) {
    const snapshot = inventory()
    snapshot.workspaces[0].panes[1].agent = agent
    mobile('quoted reply by tap and swipe on ' + agent, async f => {
      const {page} = f
      await overview(page).tap()
      const editor = page.getByLabel('Message ' + agent, {exact:true})
      await editor.fill('Why?')
      await page.locator('[data-message="2"] .reply-to').tap()
      assert.equal(await editor.evaluate(el=>document.activeElement===el),true)
      await page.locator('.reply-preview').getByText('All tests passed.').waitFor()
      await button(page,'Cancel reply').tap()
      assert.equal(await editor.inputValue(),'Why?')
      const row = page.locator('[data-message="3"]')
      const touch = (type,x) => row.evaluate((node,[type,x])=>{
        const pt={clientX:x,clientY:120}
        node.dispatchEvent(Object.assign(new Event(type,{bubbles:true}),{
          touches:type==='touchend'?[]:[pt],changedTouches:[pt]
        }))
      },[type,x])
      for (const cancel of [true,false]) {
        await touch('touchstart',240)
        await touch('touchmove',205)
        assert.ok(await row.evaluate(el=>parseFloat(getComputedStyle(el).translate)<0))
        await touch('touchmove',150)
        assert.ok(await row.evaluate(el=>el.classList.contains('reply-armed')))
        assert.equal(await page.locator('.reply-preview').count(),0)
        if(cancel) await touch('touchmove',230)
        await touch('touchend',cancel?230:150)
        assert.equal(await page.locator('.reply-pulling').count(),0)
        if(cancel) assert.equal(await page.locator('.reply-preview').count(),0)
      }
      await page.locator('.reply-preview').getByText('Second line /model').waitFor()
      assert.equal(await drawer(page).count(),0)
      await button(page,'Send').tap()
      await page.locator('.reply-preview').waitFor({state:'detached'})
      await page.getByText('Why?', {exact:false}).first().waitFor()
      await page.waitForTimeout(150)
      const sent=f.requests.filter(q=>q.op==='prompt.send')
      assert.equal(sent.length,1)
      assert.match(sent[0].text,/^Replying to .*:\n> Second line\n> \/model\n\nMy reply:\nWhy\?$/)
      assert.equal(sent[0].paneId,'p')
      assert.equal(await editor.inputValue(),'')
    }, {snapshot,content(q,data){
      data.page.messages.push({role:'assistant',key:'3',text:'Second line\n/model'})
      return data
    }})
  }
  mobile('wide workspace sidebar slides away and back without losing drafts or filters', async ({ page }) => {
    await page.setViewportSize({ width: 1080, height: 680 })
    await overview(page).tap()
    await answer(page).waitFor()
    await field(page).fill('Keep this draft')
    const search = page.getByPlaceholder('Search workspaces or panes')
    await page.locator('.search-trigger').tap()
    await search.fill('Remote')
    const panel = page.locator('.chat-panel')
    const before = await panel.boundingBox()
    const hide = button(page, 'Hide workspace sidebar')
    const show = button(page, 'Show workspace sidebar')
    const border = await hide.evaluate(el => getComputedStyle(el).borderTopColor)
    await hide.tap()
    await page.waitForFunction(() => document.querySelector('.workspace-rail').getBoundingClientRect().right <= 1)
    assert.ok((await panel.boundingBox()).width > before.width + 350)
    assert.equal(await show.getAttribute('aria-expanded'), 'false')
    await show.hover()
    assert.equal(await show.evaluate(el => getComputedStyle(el).borderTopColor), border)
    await show.press('Enter')
    assert.ok(await hide.evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none'))
    await page.waitForFunction(() => document.querySelector('.workspace-rail').getBoundingClientRect().left === 0)
    assert.equal(await page.locator('.search-trigger').innerText(), 'Remote')
    assert.equal(await field(page).inputValue(), 'Keep this draft')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await swipe(page, 720, -80, 90)
    await swipe(page, 720, -20, 2)
    assert.ok(await hide.isVisible())
    await swipe(page, 240, -100, 4, '.workspace-rail .workspace-directory')
    await show.waitFor()
    await swipe(page, 400, 100, 4)
    await hide.waitFor()
    await hide.tap()
    await show.waitFor()
    await page.setViewportSize({ width: 390, height: 680 })
    await switcher(page).waitFor()
    assert.equal(await show.count(), 0)
    await page.setViewportSize({ width: 1080, height: 680 })
    await show.tap()
    await hide.waitFor()
    if (page.context().browser().browserType().name() === 'chromium') {
      const session = await page.context().newCDPSession(page)
      const drag = async (x, dx) => {
        for (const [type, delta] of [['touchStart', 0], ['touchMove', dx / 2], ['touchMove', dx], ['touchEnd', dx]]) {
          await session.send('Input.dispatchTouchEvent', {
            type, touchPoints: type === 'touchEnd' ? [] : [{ x: x + delta, y: 310 }],
          })
        }
      }
      await drag(720, -110)
      await show.waitFor()
      await drag(400, 110)
      await session.detach()
    } else {
      await swipe(page, 720, -100, 4)
      await show.waitFor()
      await swipe(page, 400, 100, 5)
    }
    await hide.waitFor()
    await hide.tap()
    await show.waitFor()
    assert.equal(await field(page).inputValue(), 'Keep this draft')
  })

  mobile('empty media opens from the chat menu and returns to the draft', async f => {
    const { page } = f
    await overview(page).tap()
    await answer(page).waitFor()
    await field(page).fill('Stay here')
    await button(page, 'More session actions').tap()
    await button(page, 'Open media, 0 new of 0').tap()
    await item(page, 'No media yet').waitFor()
    await button(page, 'Close media').tap()
    await page.locator('.media-dialog').waitFor({ state: 'detached' })
    assert.equal(await field(page).inputValue(), 'Stay here')
  })

  mobile('tasks open from the swipe drawer and chat menu without losing a draft', async f => {
    const { page } = f
    const capture = async name => {
      if (process.env.TASK_SHOTS) await page.screenshot({ path: process.env.TASK_SHOTS + name + '.png', animations: 'disabled' })
    }
    await page.setViewportSize({ width: 555, height: 780 })
    await overview(page).waitFor()
    await capture('workspaces')
    await overview(page).tap()
    await answer(page).waitFor()
    await field(page).fill('Stay here')
    await field(page).blur()
    f.respond = q => q.op === 'tasks.get' ? { tasks: { sampledAtMs: Date.now(), cpuPercent: 37,
      physicalTotalBytes: 16 * 1024 ** 3, physicalAvailableBytes: 6 * 1024 ** 3,
      capacity: 20, allocated: 0, running: 0, waiting: 0, truncated: false, rows: [] } } : {}
    for (const width of [320, 390, 555]) {
      await page.setViewportSize({ width, height: 780 })
      for (const origin of ['drawer', 'menu']) {
        if (origin === 'drawer') await swipe(page, 160, 92, 4)
        else await button(page, 'More session actions').tap()
        const action = button(page, 'Tasks')
        await action.waitFor()
        await capture(origin + width)
        assert.ok(await action.evaluate(el => el.getBoundingClientRect().right <= innerWidth &&
          el.offsetHeight >= 44 && el.parentElement.scrollWidth <= el.parentElement.clientWidth))
        await action.tap()
        await item(page, 'No running or waiting tasks.').waitFor()
        if (origin === 'drawer') await page.goBack()
        else if (width === 390) await page.keyboard.press('Escape')
        else await button(page, 'Close tasks').tap()
        await page.locator('.tasks-dialog').waitFor({ state: 'detached' })
        assert.ok(await action.evaluate(el => el === document.activeElement))
        await button(page, origin === 'drawer' ? 'Close pane switcher' : 'Hide session controls').tap()
        assert.equal(await field(page).inputValue(), 'Stay here')
      }
    }
  }, { snapshot: { ...inventory(), tasksAvailable: true } })

  mobile('pane drawer creates in the current or a collapsed workspace without losing a draft', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 640 })
    await overview(page).tap()
    await field(page).fill('Keep this draft')
    for (const [action, name] of [['New session', 'Client'], ['New session in Server', 'Server']]) {
      await switcher(page).tap()
      const panel = drawer(page)
      if (name === 'Server') await button(panel, 'Server').tap()
      await button(panel, action).tap()
      await panel.waitFor({ state: 'detached' })
      const dialog = page.getByRole('dialog', { name: 'New session' })
      await item(dialog, 'Add a pane to ' + name).waitFor()
      await button(dialog, 'Close dialog').tap()
      await dialog.waitFor({ state: 'detached' })
      assert.equal(await field(page).inputValue(), 'Keep this draft')
    }
    assert.ok(!f.requests.some(q => q.op === 'session.create'))
  }, { snapshot: (() => {
    const data = inventory()
    data.workspaces[0].name = 'Client'
    data.workspaces.push({ id: 's', name: 'Server', saved: false, panes: [{ ...data.workspaces[0].panes[0], id: 'second' }] })
    data.launch = [{ agent: 'codex', accounts: [{ id: 'a', name: 'Default' }] }]
    return data
  })() })

  mobile('pane drawer opens by tap, gutter and mid-chat swipe, isolates search and preserves drafts', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 640 })
    await page.getByRole('searchbox').fill('Remote access')
    await overview(page).tap()
    await answer(page).waitFor()
    await field(page).fill('Stay here')
    await field(page).blur()
    await swipe(page, 4, 90, 2)
    await swipe(page, 35, 18, 110)
    assert.equal(await drawer(page).count(), 0)
    await swipe(page, 160, -82, 3)
    await swipe(page, 160, 45, 70)
    assert.equal(await drawer(page).count(), 0)
    await swipe(page, 160, 92, 4)
    await drawer(page).waitFor()
    await button(page, 'Close pane switcher').tap()
    await drawer(page).waitFor({ state: 'detached' })
    await swipe(page, 33, 88, 8)
    const panel = drawer(page)
    await panel.waitFor()
    assert.equal(await panel.getByRole('searchbox').inputValue(), '')
    assert.equal(await panel.locator('[aria-current=true]').count(), 1)
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && el.clientWidth < innerWidth))
    await panel.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)))
    const box = await panel.boundingBox()
    assert.ok(box.x === 0 && box.width >= 270 && box.width < 320)
    if (process.env.REMOTE_DRAWER_SCREEN) await page.screenshot({ path: process.env.REMOTE_DRAWER_SCREEN })
    await panel.getByRole('searchbox').fill('Other')
    await item(panel, 'Other pane').tap()
    await item(page, '12 passed').waitFor()
    await panel.waitFor({ state: 'detached' })
    assert.equal(await field(page).inputValue(), '')
    await switcher(page).tap()
    await item(panel, 'Remote access').tap()
    await answer(page).waitFor()
    assert.equal(await field(page).inputValue(), 'Stay here')
    await switcher(page).tap()
    await button(page, 'Close pane switcher').tap()
    await panel.waitFor({ state: 'detached' })
    await page.setViewportSize({ width: 1100, height: 720 })
    await page.locator('.workspace-rail').waitFor()
    assert.equal(await switcher(page).count(), 0)
    await button(page, 'Search open workspaces, panes or agents').tap()
    assert.equal(await page.getByRole('searchbox').inputValue(), 'Remote access')
    assert.ok(f.requests.every(q => q.op === 'watch'))
  })

  mobile('browser history traverses directory, chat and live without exposing drafts or replaying writes', async f => {
    const { page } = f
    await page.getByRole('searchbox').fill('Remote access')
    await overview(page).tap()
    await answer(page).waitFor()
    await field(page).fill('Private draft')
    await button(page, 'Show session controls').tap()
    await button(page, 'Live output').tap()
    await item(page, '12 passed').waitFor()
    const url = page.url()
    const state = await page.evaluate(() => JSON.stringify(history.state))
    assert.doesNotMatch(state, /Private draft|Remote access|pair=|setup=|All tests passed/)
    assert.equal(new URL(url).hash, '')
    await page.goBack()
    await answer(page).waitFor()
    await page.goBack()
    await overview(page).waitFor()
    assert.equal(await page.getByRole('searchbox').inputValue(), 'Remote access')
    await page.goForward()
    await answer(page).waitFor()
    assert.equal(await field(page).inputValue(), 'Private draft')
    await page.goForward()
    await item(page, '12 passed').waitFor()
    assert.ok(f.requests.every(q => q.op === 'watch'))
    assert.equal(f.connections, 1)
  })

  mobile('browser history dismisses the drawer and follows pane switches in both directions', async f => {
    const { page } = f
    await overview(page).tap()
    await answer(page).waitFor()
    await switcher(page).tap()
    await drawer(page).waitFor()
    await page.goBack()
    await drawer(page).waitFor({ state: 'hidden' })
    await answer(page).waitFor()
    await switcher(page).tap()
    await item(drawer(page), 'Other pane').tap()
    await item(page, '12 passed').waitFor()
    await page.goBack()
    await answer(page).waitFor()
    await page.goForward()
    await item(page, '12 passed').waitFor()
    assert.ok(f.requests.every(q => q.op === 'watch'))
  })

  mobile('browser history never targets a replacement pane on Forward', async f => {
    const { page } = f
    await overview(page).tap()
    await answer(page).waitFor()
    await field(page).fill('Belongs to original')
    await button(page, 'Show session controls').tap()
    await button(page, 'Back to workspaces').tap()
    await overview(page).waitFor()
    const next = inventory()
    Object.assign(next.workspaces[0].panes[1], { generation: 'replaced', name: 'Replacement' })
    f.snapshot = next
    await f.push(next)
    await item(page, 'Replacement').waitFor()
    await page.goForward()
    await page.getByText(/Session changed/).waitFor()
    assert.equal(await field(page).count(), 0)
    assert.ok(!f.requests.some(q => q.generation === 'replaced'))
  })

  mobile('browser history keeps the chat reading position and backs out of media one level at a time', async f => {
    const { page } = f
    const messages = Array.from({ length: 42 }, (_, i) => ({ key: String(i), role: 'assistant', text: 'Row ' + i }))
    f.content = (_, data) => data.page ? { ...data, page: { found: true, messages } } : data
    await overview(page).tap()
    await item(page, 'Row 41').waitFor()
    await button(page, 'Show session controls').tap()
    const position = () => item(page, 'Row 9').evaluate(el =>
      el.getBoundingClientRect().top - el.closest('.thread').getBoundingClientRect().top)
    await item(page, 'Row 9').evaluate(el => el.scrollIntoView({ block: 'start' }))
    await page.locator('.latest').waitFor()
    const before = await position()
    await button(page, 'Live output').tap()
    await item(page, '12 passed').waitFor()
    await button(page, 'Show session controls').tap()
    await button(page, 'Back').tap()
    await page.locator('.latest').waitFor()
    await page.waitForFunction(() => document.querySelector('.thread')?.scrollTop > 0)
    assert.ok(Math.abs((await position()) - before) < 3)
    await button(page, 'Show session controls').tap()
    await page.getByRole('button', { name: /^Open media/ }).tap()
    const gallery = page.getByRole('dialog', { name: 'Session media' })
    await item(gallery, 'clip.webm').tap()
    await button(gallery, 'Next media').waitFor()
    await page.goBack()
    await item(gallery, 'Session media').waitFor()
    await page.goBack()
    await gallery.waitFor({ state: 'detached' })
    await page.goForward()
    await item(gallery, 'Session media').waitFor()
    await page.goForward()
    await button(gallery, 'Next media').waitFor()
    assert.ok(f.requests.every(q => q.op === 'watch' || q.op === 'media.read'))
  }, { snapshot: (() => {
    const snapshot = inventory()
    snapshot.workspaces[0].panes[1].media = [{ id: 'media1', name: 'clip.webm', kind: 'video', shownAt: 10 }]
    return snapshot
  })() })

  mobile('browser history cancels a confirmation without executing it or leaving chat', async f => {
    const { page } = f
    await overview(page).tap()
    await answer(page).waitFor()
    await button(page, 'Show session controls').tap()
    await button(page, 'Close pane').tap()
    const dialog = page.getByRole('dialog')
    await dialog.waitFor()
    await page.goBack()
    await dialog.waitFor({ state: 'detached' })
    await answer(page).waitFor()
    assert.ok(f.requests.every(q => q.op === 'watch'))
  })

  mobile('browser history returns to the PC list then reconnects without a new pairing', async f => {
    const { page } = f
    await page.locator('.connection-device').tap()
    await item(page, 'Your computers').waitFor()
    await page.goForward()
    await overview(page).waitFor()
    assert.equal(new URL(page.url()).hash, '')
    assert.ok(f.requests.every(q => q.op === 'watch'))
  })

  mobile('browser history traverses saved panes and protects unsent drafts on leaving a PC', async f => {
    const { page } = f
    await button(page, 'Saved').tap()
    await item(page, 'Saved conversation').tap()
    await answer(page).waitFor()
    await page.goBack()
    await item(page, 'Saved conversation').waitFor()
    await page.goBack()
    await overview(page).waitFor()
    await overview(page).tap()
    await answer(page).waitFor()
    await field(page).fill('Unsaved words')
    await page.goBack()
    await overview(page).waitFor()
    await page.goBack()
    await page.getByText(/Keep this PC open/).waitFor()
    await overview(page).tap()
    await answer(page).waitFor()
    assert.equal(await field(page).inputValue(), 'Unsaved words')
  }, { snapshot: (() => {
    const snapshot = inventory()
    const saved = inventory(undefined, true).workspaces[0]
    saved.id = 'archive'
    saved.name = 'Archived'
    saved.panes[1].name = 'Saved conversation'
    snapshot.workspaces.push(saved)
    return snapshot
  })() })

  mobile('browser history does not silently swap a saved workspace snapshot on Forward', async f => {
    const { page } = f
    await overview(page).tap()
    await answer(page).waitFor()
    await page.goBack()
    await overview(page).waitFor()
    const saved = f.snapshot.workspaces[0]
    saved.generation = 'next-snapshot'
    saved.panes[1].name = 'Updated saved pane'
    await f.push(f.snapshot)
    await item(page, 'Updated saved pane').waitFor()
    await page.goForward()
    await page.getByText(/Session changed/).waitFor()
    assert.equal(await answer(page).count(), 0)
  }, { snapshot: (() => {
    const snapshot = inventory(undefined, true)
    snapshot.workspaces[0].generation = 'first-snapshot'
    return snapshot
  })() })

  mobile('browser history restores recent session search and preview without resuming', async f => {
    const { page } = f
    f.respond = q => {
      if (q.op === 'session.list') return { recent: [
        { id: 'one', name: 'Earlier project', agent: 'codex', updatedAtMs: 42 },
        { id: 'two', name: 'Another project', agent: 'codex', updatedAtMs: 43 },
      ] }
      if (q.op === 'thread.get') return history('Preview only', 'preview')
      return {}
    }
    await page.getByRole('button', { name: /^Recent sessions for SwarmTerm GN / }).tap()
    const search = page.getByLabel('Search recent sessions')
    await search.fill('Earlier')
    await item(page, 'Earlier project').tap()
    await item(page, 'Preview only').waitFor()
    await page.goBack()
    await search.waitFor()
    assert.equal(await search.inputValue(), 'Earlier')
    await page.goForward()
    await item(page, 'Preview only').waitFor()
    assert.ok(f.requests.every(q => ['watch', 'thread.get', 'session.list'].includes(q.op)))
  })
}
