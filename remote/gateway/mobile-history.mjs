import assert from 'node:assert/strict'
import { inventory } from './mobile-fixture.mjs'

function range(first, last, older = first > 1 ? 'before-' + first : undefined) {
  const messages = []
  for (let n = first; n <= last; n++) {
    messages.push({ role: 'assistant', key: String(n), text: 'Row ' + n })
  }
  return { messages, older, found: true, truncated: false }
}

const pushPage = (f, page) => f.push({ id: 'content', target: 'w/p', generation: 'g1', page })
const earlier = (page) => page.getByRole('button', { name: 'Earlier messages' })
const cursors = (f) => f.requests.filter((q) => q.op === 'thread.get').map((q) => q.before)
const row = (page, n) => page.getByText('Row ' + n, { exact: true })
const position = (page, n) => row(page, n).evaluate((el) =>
  el.getBoundingClientRect().top - el.closest('.thread').getBoundingClientRect().top)
const toTop = (page) => page.locator('.thread').evaluate((el) => { el.scrollTop = 0 })
const frames = (page) => page.evaluate(() => new Promise((resolve) =>
  requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))))
const align = (node) => node.evaluate((el) => {
  const thread = el.closest('.thread')
  thread.scrollTop += el.getBoundingClientRect().top - thread.getBoundingClientRect().top + 8
})
const foreground = (page) => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))

async function open(f, tail) {
  f.content = (_, data) => ({ ...data, page: tail })
  await f.page.getByText('Remote access', { exact: true }).click()
  await row(f.page, tail.messages.at(-1).key).waitFor()
}

async function rows(page, first, last) {
  assert.deepEqual(await page.locator('.thread .assistant p').allTextContents(),
    range(first, last).messages.map((m) => m.text))
}

export function registerHistory(mobile) {
  const split = inventory()
  Object.assign(split.workspaces[0].panes[0], { history: true, agent: 'claude-code', status: 'working' })
  mobile('history scroll opens each split-view chat at the tail through late message reflow', async (f) => {
    const { page } = f
    await page.setViewportSize({ width: 1060, height: 756 })
    f.content = (q, data) => {
      const tail = range(1, q.paneId === 'p' ? 28 : 32)
      for (const m of tail.messages.slice(0, -1)) m.text += ' A sentence that wraps across several lines.'.repeat(6)
      return { ...data, page: tail }
    }
    const gap = () => page.locator('.thread').evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
    for (const [name, last] of [['Other pane', 32], ['Remote access', 28], ['Other pane', 32]]) {
      await page.getByText(name, { exact: true }).click()
      await row(page, last).waitFor()
      await frames(page)
      assert.ok(await gap() < 2)
      // Font metrics and inline previews can settle after the initial commit
      // without changing the size of the viewport or causing a React render.
      await page.locator('.thread .assistant').first().evaluate(el => { el.style.paddingBottom = '140px' })
      await frames(page)
      assert.ok(await gap() < 2, name + ' opened ' + await gap() + 'px above the latest message')
    }
    for (const [width, height] of [[320, 568], [844, 390], [768, 1024], [1440, 900], [360, 764]]) {
      await page.setViewportSize({ width, height })
      await frames(page)
      await page.locator('.thread .assistant').first().evaluate(el => {
        el.style.paddingBottom = (parseFloat(el.style.paddingBottom) + 60) + 'px'
      })
      await frames(page)
      assert.ok(await gap() < 2, width + '×' + height + ' lost the tail')
    }
    await align(page.locator('.thread .assistant').nth(12))
    await page.locator('.latest').waitFor()
    await page.locator('.thread .assistant').last().evaluate(el => { el.style.paddingBottom = '160px' })
    await frames(page)
    assert.ok(await gap() > 160)
    assert.deepEqual(cursors(f), [])
  }, { snapshot: split })

  mobile('chat keeps Earlier messages enabled until keyboard activation', async f => {
    const { page } = f
    f.respond = () => ({ page: range(1, 19) })
    await open(f, range(20, 40))
    await page.getByLabel('Message codex').fill('Keep this draft')
    await frames(page)
    await earlier(page).focus()
    await frames(page)
    assert.deepEqual(cursors(f), [])
    assert.ok(await earlier(page).evaluate(el => document.activeElement === el && !el.disabled &&
      el.getBoundingClientRect().top >= el.closest('.thread').getBoundingClientRect().top - 1))
    await page.keyboard.press('Enter')
    await row(page, 1).waitFor()
    assert.deepEqual(cursors(f), ['before-20'])
  })
  mobile('chat keeps the last keyboard-focused reply visible above a question', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 360 })
    await open(f, range(1, 8))
    Object.assign(f.snapshot.workspaces[0].panes[1], {
      status: 'blocked', action: 'pick', input: 'wait',
      questionForm: { token: 'route', mode: 'single', question: 'Choose a route',
        options: [{ id: 'one', label: 'Express' }, { id: 'two', label: 'Scenic' }] },
    })
    await f.push(f.snapshot)
    await page.getByText('Choose a route').waitFor()
    const replies = page.getByRole('button', { name: 'Reply to this message' })
    await replies.nth(6).focus()
    await page.locator('.latest').waitFor()
    if (page.context().browser().browserType().name() === 'webkit') await replies.last().focus()
    else await page.keyboard.press('Tab')
    await frames(page)
    const position = await replies.last().evaluate(el => {
      const box = el.getBoundingClientRect()
      const area = el.closest('.thread').getBoundingClientRect()
      return { focused: document.activeElement === el, above: box.top - area.top, below: area.bottom - box.bottom }
    })
    assert.ok(position.focused && position.above >= -1 && position.below >= -1, JSON.stringify(position))
  })
  mobile('search in chat keeps keyboard focus below the author filters', async f => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 360 })
    await open(f, range(1, 12))
    await page.getByRole('button', { name: 'More session actions' }).press('Enter')
    await page.getByRole('button', { name: 'Search in chat' }).press('Enter')
    await page.getByLabel('Search messages').fill('Row')
    await page.getByRole('button', { name: 'All results' }).press('Enter')
    const hits = page.locator('.find-hit')
    await hits.last().focus()
    // WebKit can skip buttons in the system tab order. Check the same
    // scrolling path with explicit focus when full keyboard access is off.
    for (let i = 10; i >= 0; i--) {
      if (page.context().browser().browserType().name() === 'webkit') await hits.nth(i).focus()
      else await page.keyboard.press('Shift+Tab')
      await frames(page)
      assert.ok(await hits.nth(i).evaluate(el => {
        const box = el.getBoundingClientRect()
        return document.activeElement === el &&
          box.top >= document.querySelector('.find-filters').getBoundingClientRect().bottom - 1 &&
          box.bottom <= innerHeight + 1
      }), 'focused search result ' + i)
    }
  })
  for (const agent of ['codex','claude-code']) {
    const snapshot=inventory()
    snapshot.workspaces[0].panes[1].agent=agent
    mobile('search in chat scans older pages, filters authors and restores '+agent,async f=>{
      const {page}=f
      const button=name=>page.getByRole('button',{name,exact:true})
      const tail=range(22,40)
      tail.messages[4].text='Task **history** is available'
      tail.messages[10].text='Task history?'
      tail.messages[10].role='user'
      f.respond=q=>{
        assert.equal(q.op,'thread.get')
        return {page:q.before==='before-22'?range(10,21):{found:true,messages:[
          {role:'assistant',key:'1',text:'Task history from last week.'}
        ]}}
      }
      await open(f,tail)
      const composer=page.getByLabel('Message '+agent,{exact:true})
      await composer.fill('Preserved draft')
      // Let the composer finish resizing before setting the reading position.
      // Following the tail during that resize can undo a programmatic scroll.
      await composer.blur()
      await frames(page)
      await align(row(page,30))
      await page.locator('.latest').waitFor()
      const before=await position(page,30)
      assert.ok(Math.abs(before+8)<2,'reading row did not align: '+before)
      await button('More session actions').tap()
      await button('Search in chat').tap()
      const input=page.getByLabel('Search messages')
      await input.fill('Task history')
      await page.getByText('1 of 3',{exact:true}).waitFor()
      assert.deepEqual(cursors(f),['before-22','before-10'])
      await button('Older match').tap()
      await page.getByText('2 of 3',{exact:true}).waitFor()
      await button('All results').tap()
      await button('Agent 2').tap()
      assert.equal(await composer.isVisible(), false, 'controls behind search must leave the tab order')
      await page.getByText('2 matches',{exact:true}).waitFor()
      await button('Agent 2').press('Escape')
      assert.ok(await button('All results').evaluate(el => el === document.activeElement))
      await button('All results').tap()
      await page.locator('.find-hit').last().tap()
      // Touch activation can arrive after the next few animation frames.
      // Wait for selection and the return to chat before measuring the row.
      await page.getByText('2 of 2',{exact:true}).waitFor()
      await frames(page)
      const offset=await page.locator('[data-message="1"]').evaluate(node=>
        node.getBoundingClientRect().top-node.closest('.thread').getBoundingClientRect().top)
      assert.ok(offset>=0 && offset<300)
      await input.fill('[missing]')
      await page.getByText('No matches',{exact:true}).waitFor()
      await button('Clear search').tap()
      assert.equal(await input.inputValue(),'')
      await button('Cancel').tap()
      await page.locator('.chat-search').waitFor({state:'detached'})
      await frames(page)
      const after=await position(page,30)
      assert.ok(Math.abs(after-before)<2,'reading row moved from '+before+' to '+after)
      assert.equal(await page.getByLabel('Message '+agent,{exact:true}).inputValue(),'Preserved draft')
      assert.equal(await page.locator('.chat-search').count(),0)
    },{snapshot})
  }
  mobile('chat header toggle keeps the current row in view', async (f) => {
    const { page } = f
    await open(f, range(1, 25))
    await align(row(page, 8))
    await page.locator('.latest').waitFor()
    const y = await position(page, 8)
    for (const name of ['Show session controls', 'Hide session controls']) {
      await page.getByRole('button', { name }).tap()
      await frames(page)
      assert.ok(Math.abs(await position(page, 8) - y) < 2)
    }
  })


  mobile('history scroll keeps unseen rows from a delayed gap read as newer sparse watches arrive', async (f) => {
    const { page } = f
    await open(f, range(1, 20))
    await align(row(page, 8))
    await page.locator('.latest').waitFor()
    const y = await position(page, 8)
    const first = Promise.withResolvers()
    const next = Promise.withResolvers()
    f.respond = (q) => {
      if (q.before === 'first') first.resolve(q)
      else next.resolve(q)
    }
    await pushPage(f, range(21, 20, 'first'))
    const read = await first.promise
    await pushPage(f, range(21, 20, 'intermediate'))
    await pushPage(f, range(21, 20, 'newest'))
    await f.push({ id: read.id, page: range(19, 22) })
    await row(page, 22).waitFor()
    const later = await next.promise
    assert.deepEqual(cursors(f), ['first', 'newest'])
    assert.ok(Math.abs(await position(page, 8) - y) < 2)
    await f.push({ id: later.id, page: range(22, 24) })
    await row(page, 24).waitFor()
    await rows(page, 1, 24)
    assert.ok(Math.abs(await position(page, 8) - y) < 2)
  })

  mobile('history scroll follows a sparse watch cursor through omitted records without losing the prior edge', async (f) => {
    const { page } = f
    await open(f, range(12, 31))
    f.respond = (q) => {
      if (q.before === 'sparse') return { page: { ...range(35, 34, 'next'), truncated: true } }
      if (q.before === 'next') return { page: range(29, 34) }
      return { page: range(1, 11) }
    }
    const sparse = range(35, 34, 'sparse')
    await pushPage(f, sparse)
    await row(page, 34).waitFor({ timeout: 5000 })
    await rows(page, 12, 34)
    const omitted = page.getByText('Some messages are unavailable.', { exact: true })
    await omitted.waitFor()
    await pushPage(f, sparse)
    await toTop(page)
    await row(page, 1).waitFor()
    await rows(page, 1, 34)
    await omitted.waitFor()
    assert.deepEqual(cursors(f), ['sparse', 'next', 'before-12'])
    assert.equal(await page.getByText(/Recent history only|Waiting for the PC/).count(), 0)
  })

  mobile('history scroll keeps a wrapped message in place across rotation and the desktop breakpoint', async (f) => {
    const { page } = f
    const tail = range(1, 35)
    for (const m of tail.messages.slice(0, -1)) m.text += ' A line that wraps on a phone.'.repeat(12)
    await open(f, tail)
    const message = page.locator('.thread .assistant').nth(15)
    const y = () => message.evaluate((el) =>
      el.getBoundingClientRect().top - el.closest('.thread').getBoundingClientRect().top)
    await align(message)
    await page.locator('.latest').waitFor()
    const start = await y()
    for (const [width, height] of [[844, 390], [1060, 740], [360, 800]]) {
      await page.setViewportSize({ width, height })
      await frames(page)
      const current = await y()
      assert.ok(Math.abs(current - start) < 2, width + 'px width moved the message from ' + start + ' to ' + current)
    }
    assert.deepEqual(cursors(f), [])
  })

  mobile('history scroll restores the reading position on a network retry and ignores a late reply', async (f) => {
    const { page } = f
    await open(f, range(21, 40))
    f.respond = () => ({ page: range(5, 20) })
    await toTop(page)
    await row(page, 5).waitFor()
    let interrupted
    f.respond = (q) => { interrupted = q }
    await toTop(page)
    await page.locator('.earlier:disabled').waitFor()
    await align(row(page, 12))
    await frames(page)
    const y = await position(page, 12)
    f.content = (_, data) => ({ ...data, page: range(27, 46) })
    f.disconnect()
    await page.getByText(/Connecting to PC/).waitFor()
    assert.equal(await page.locator('.thread, .composer, .session-controls, .earlier').count(), 0)
    await foreground(page)
    await row(page, 46).waitFor()
    await rows(page, 5, 46)
    assert.ok(Math.abs(await position(page, 12) - y) < 2)
    await f.push({ id: interrupted.id, page: range(1, 4) })
    await pushPage(f, range(28, 47))
    await row(page, 47).waitFor()
    await rows(page, 5, 47)
    assert.deepEqual(cursors(f), ['before-21', 'before-5'])
    assert.equal(await page.getByText(/Delivery unknown/).count(), 0)
  })

  for (const reason of ['network retry', 'replaced snapshot', 'expired sign-in']) {
    mobile('saved chat invalidates resume consent on ' + reason, async (f) => {
      const { page } = f
      const workspace = f.snapshot.workspaces[0]
      const pane = workspace.panes[1]
      workspace.generation = pane.action = 'first'
      await f.push(f.snapshot)
      await open(f, range(21, 40))
      f.respond = (q) => q.op === 'thread.get' ? { page: range(5, 20) } : {}
      await toTop(page)
      await row(page, 5).waitFor()
      await align(row(page, 12))
      await frames(page)
      const y = await position(page, 12)
      const resume = page.getByRole('button', { name: 'Resume', exact: true })
      const dialog = page.getByRole('dialog', { name: 'Resume session?' })
      await page.getByRole('button', { name: 'Show session controls' }).tap()
      await resume.tap()
      await dialog.waitFor()
      workspace.generation = pane.action = 'second'
      if (reason === 'replaced snapshot') pane.id = 'different'
      if (reason === 'expired sign-in') f.expired = true
      f.content = (_, data) => ({ ...data, page: range(27, 46) })
      f.disconnect()
      await page.getByText(/Connecting to PC/).waitFor()
      assert.equal(await page.locator('.thread, dialog[open]').count(), 0)
      await foreground(page)
      if (f.expired) {
        await page.getByText(/Session expired/).waitFor()
        f.expired = false
        await foreground(page)
      }
      if (reason === 'replaced snapshot') {
        await page.getByText(/Session changed/).waitFor()
        await page.getByText('Remote access', { exact: true }).tap()
      }
      await row(page, 46).waitFor()
      assert.equal(await dialog.count(), 0)
      assert.ok(!f.requests.some((q) => q.op === 'session.resume'))
      if (reason === 'network retry') {
        await rows(page, 5, 46)
        assert.ok(Math.abs(await position(page, 12) - y) < 2)
        assert.deepEqual(cursors(f), ['before-21'])
        await page.getByRole('button', { name: 'Show session controls' }).tap()
        await resume.tap()
        await dialog.getByRole('button', { name: 'Resume on PC' }).tap()
        await page.getByRole('searchbox').waitFor()
        assert.deepEqual(f.requests.filter((q) => q.op === 'session.resume').map((q) => q.action), ['second'])
      } else if (reason === 'expired sign-in') {
        await rows(page, 5, 46)
      } else {
        await rows(page, 27, 46)
        assert.equal(await page.locator('.latest').count(), 0)
      }
    }, { snapshot: inventory('g2', true) })
  }

  // Use one relay per outage. Forcing three foreground retries within one
  // second would exceed the real gateway's desktop frame budget.
  for (const reason of ['PC reconnect', 'generation change', 'expired sign-in', 'removed PC']) {
    const keeps = reason === 'PC reconnect' || reason === 'expired sign-in'
    mobile('history scroll ' + (keeps ? 'keeps' : 'forgets') + ' loaded pages on ' + reason, async (f) => {
      const { page } = f
      await open(f, range(21, 40))
      f.respond = () => ({ page: range(5, 20) })
      await toTop(page)
      await row(page, 5).waitFor()
      if (reason === 'generation change') f.snapshot.workspaces[0].panes[1].generation = 'g4'
      if (reason === 'expired sign-in') f.expired = true
      if (reason === 'removed PC') {
        await page.route('**/api/devices', (route) => route.fulfill({ json: [] }), { times: 1 })
      }
      f.content = (_, data) => ({ ...data, page: range(22, 41) })
      f.disconnect(reason === 'PC reconnect' ? 4001 : undefined)
      await page.getByText(/Connecting to PC/).waitFor()
      await foreground(page)
      if (f.expired || reason === 'removed PC') {
        await page.getByText(/Session expired|account that owns this PC/).waitFor()
        f.expired = false
        await foreground(page)
      }
      await row(page, 41).waitFor()
      await rows(page, keeps ? 5 : 22, 41)
      if (!keeps) assert.equal(await page.locator('.latest').count(), 0)
    })
  }

  mobile('history scroll keeps the reading position during a rolling update and a delayed prepend', async (f) => {
    const { page } = f
    let read
    f.respond = (q) => {
      if (q.op !== 'thread.get') return {}
      read = q
    }
    Object.assign(f.snapshot.workspaces[0].panes[1], { status: 'working', action: 'steer' })
    await open(f, range(12, 31))
    await page.getByLabel('Message codex').fill('Keep working')
    await toTop(page)
    await page.locator('.earlier:disabled').waitFor({ timeout: 3000 })
    const y = await position(page, 13)
    await pushPage(f, range(15, 34))
    await row(page, 34).waitFor()
    assert.ok(Math.abs(await position(page, 13) - y) < 2)
    await page.getByRole('button', { name: 'Send', exact: true }).tap()
    await page.waitForFunction(() => document.querySelector('textarea').value === '')
    await f.untilRequest(requests => requests.some(q => q.op === 'prompt.send'))
    assert.equal(f.requests.find((q) => q.op === 'prompt.send').action, 'steer')
    // The user can keep reading while the request is in flight.
    await page.locator('.thread').evaluate((el) => { el.scrollTop = 90 })
    // Let the browser dispatch the scroll event before delivering the older page.
    await frames(page)
    const moved = await position(page, 13)
    assert.deepEqual(cursors(f), ['before-12'])
    await f.push({ id: read.id, page: range(4, 12) })
    await row(page, 4).waitFor()
    assert.ok(Math.abs(await position(page, 13) - moved) < 2)
    await rows(page, 4, 34)
    f.respond = () => ({ page: range(1, 3) })
    await toTop(page)
    await row(page, 1).waitFor()
    assert.deepEqual(cursors(f), ['before-12', 'before-4'])
    assert.equal(await earlier(page).count(), 0)
    await rows(page, 1, 34)
    await page.getByRole('button', { name: /Latest/ }).tap()
    await page.waitForFunction(() => {
      const el = document.querySelector('.thread')
      return el.scrollHeight - el.scrollTop - el.clientHeight < 2
    })
  })

  mobile('history scroll keeps a good chat through transient missing and empty updates', async (f) => {
    const { page } = f
    await page.clock.install()
    await open(f, range(1, 20))
    for (const found of [false, true]) {
      await pushPage(f, { found, messages: [], truncated: false })
      f.snapshot.workspaces[0].panes[1].name = 'Tick ' + found
      await f.push(f.snapshot)
      await page.getByText('Tick ' + found, { exact: true }).waitFor()
      assert.equal(await page.getByText(/History unavailable|No messages yet/).count(), 0)
      await rows(page, 1, 20)
    }
    await f.push({ id: 'content', target: 'w/p', generation: 'g1', error: 'Transcript unavailable.' })
    f.snapshot.workspaces[0].panes[1].name = 'Read error'
    await f.push(f.snapshot)
    await page.getByText('Read error', { exact: true }).waitFor()
    assert.equal(await page.getByText(/Waiting for the PC|Transcript unavailable/).count(), 0)
    await page.clock.fastForward(7000)
    const warning = page.getByText(/Showing the last conversation/)
    await warning.waitFor()
    await rows(page, 1, 20)
    await pushPage(f, range(2, 21))
    await row(page, 21).waitFor()
    await warning.waitFor({ state: 'hidden' })
    await rows(page, 1, 21)
  })

  mobile('history scroll lets the first watch recover after a generation change without flashing old rows or errors', async (f) => {
    const { page } = f
    await page.clock.install()
    await open(f, range(1, 21))
    const unavailable = page.getByText(/History unavailable|Transcript unavailable|Showing the last conversation/)
    const reading = page.getByText(/Reading conversation/)
    async function change(generation, reply) {
      const received = Promise.withResolvers()
      f.content = (_, data) => {
        received.resolve()
        return { id: data.id, target: data.target, generation, ...reply }
      }
      const pane = f.snapshot.workspaces[0].panes[1]
      pane.generation = generation
      await f.push(f.snapshot)
      await received.promise
      // Wait until the first watch has actually reached the browser.
      pane.name = 'Reading ' + generation
      await f.push(f.snapshot)
      await page.getByText(pane.name, { exact: true }).waitFor()
      assert.equal(await unavailable.count(), 0)
      await reading.waitFor()
    }
    await change('g3', { page: { found: false, messages: [], truncated: false } })
    assert.equal(await row(page, 21).count(), 0)
    await page.clock.fastForward(3100)
    await reading.waitFor()
    await f.push({ id: 'content', target: 'w/p', generation: 'g3', page: range(41, 60) })
    await row(page, 60).waitFor()
    await page.clock.fastForward(7000)
    assert.equal(await unavailable.count(), 0)
    await change('g4', { error: 'Transcript unavailable.' })
    assert.equal(await row(page, 60).count(), 0)
    await page.clock.fastForward(7000)
    await unavailable.waitFor()
    await f.push({ id: 'content', target: 'w/p', generation: 'g4', page: range(80, 90) })
    await row(page, 90).waitFor()
    assert.equal(await unavailable.count(), 0)
    await rows(page, 80, 90)
  })

  mobile('history scroll fills the gap between disjoint live windows without dropping loaded rows', async (f) => {
    const { page } = f
    await open(f, range(1, 20))
    await toTop(page)
    await page.locator('.latest').waitFor()
    f.respond = (q) => ({ page: q.before === 'before-52' ? range(32, 51) : range(12, 31) })
    await pushPage(f, range(52, 71))
    await row(page, 21).waitFor()
    await rows(page, 1, 71)
    assert.deepEqual(cursors(f), ['before-52', 'before-32'])
    assert.equal(await page.locator('.thread').evaluate((el) => el.scrollTop), 0)
  })

  mobile('history scroll on a short saved chat waits for intent and follows empty pages', async (f) => {
    const { page } = f
    f.respond = (q) => {
      if (q.before === 'before-9') return { page: range(9, 8, 'empty') }
      if (q.before === 'empty') return { page: range(9, 9, 'same-row') }
      if (q.before === 'same-row') return { page: range(4, 8) }
      return { page: range(1, 3) }
    }
    await open(f, range(9, 9))
    const thread = page.locator('.thread')
    assert.ok(await thread.evaluate((el) => el.scrollHeight === el.clientHeight))
    assert.deepEqual(cursors(f), [])
    await thread.dispatchEvent('wheel', { deltaY: -120 })
    await row(page, 4).waitFor()
    assert.deepEqual(cursors(f), ['before-9', 'empty', 'same-row'])
    await earlier(page).tap()
    await row(page, 1).waitFor()
    await rows(page, 1, 9)
    assert.deepEqual(cursors(f), ['before-9', 'empty', 'same-row', 'before-4'])
    assert.equal(await page.locator('textarea').count(), 0)
  }, { snapshot: inventory('g2', true) })

  mobile('history scroll accepts a downward drag on an empty page and does not undo Latest', async (f) => {
    const { page } = f
    f.content = (_, data) => ({ ...data, page: range(21, 20) })
    f.respond = () => ({ page: range(4, 20) })
    await page.getByText('Remote access', { exact: true }).click()
    await earlier(page).waitFor()
    assert.deepEqual(cursors(f), [])
    await page.locator('.thread').evaluate((el) => {
      for (const [type, clientY] of [['touchstart', 100], ['touchmove', 140], ['touchmove', 185]]) {
        const event = new Event(type, { bubbles: true })
        Object.defineProperty(event, 'touches', { value: [{ clientY }] })
        el.dispatchEvent(event)
      }
    })
    await row(page, 4).waitFor()
    assert.deepEqual(cursors(f), ['before-21'])
    let read
    f.respond = (q) => { read = q }
    await earlier(page).tap()
    await page.locator('.earlier:disabled').waitFor()
    await page.locator('.latest').tap()
    await page.locator('.latest').waitFor({ state: 'hidden' })
    assert.deepEqual(cursors(f), ['before-21', 'before-4'])
    await f.push({ id: read.id, page: range(1, 3) })
    await row(page, 1).waitFor()
    await rows(page, 1, 20)
    assert.ok(await page.locator('.thread').evaluate((el) =>
      el.scrollHeight - el.scrollTop - el.clientHeight < 2))
  })

  mobile('history scroll in a recent Claude preview preserves its anchor after expiry and recovers on refusal', async (f) => {
    const { page } = f
    const item = { id: 'preview', name: 'Archived chat', agent: 'claude-code', updatedAtMs: 42 }
    f.respond = (q) => {
      if (q.op === 'session.list') return { recent: [item] }
      if (!q.before) return { page: range(17, 36) }
      if (q.before === 'before-17') return { page: range(4, 16) }
      return { error: 'Unavailable or stale target' }
    }
    await page.getByRole('button', { name: /^Recent sessions for/ }).click()
    await page.getByText('Archived chat', { exact: true }).click()
    await row(page, 36).waitFor()
    await page.clock.setFixedTime(new Date(Date.now() + 180000))
    await toTop(page)
    await row(page, 4).waitFor()
    assert.deepEqual(cursors(f), [undefined, 'before-17'])
    const y = await position(page, 17)
    assert.ok(y > 0 && y < 120, 'previous first row stays in view')
    await toTop(page)
    await page.getByText(/Refresh recent sessions/).waitFor()
    await rows(page, 4, 36)
    assert.deepEqual(cursors(f), [undefined, 'before-17', 'before-4'])
    assert.ok(f.requests.filter((q) => q.op === 'thread.get').every((q) =>
      q.workspaceId === 'w' && q.recentId === 'preview' && !q.paneId))
    await page.getByRole('button', { name: 'Resume on PC' }).tap()
    await page.locator('article').getByText(/Refresh recent sessions/).waitFor()
    assert.ok(!f.requests.some((q) => q.op === 'session.resume'))
  })

  mobile('history scroll requires a fresh recent list before opening another preview', async (f) => {
    const { page } = f
    f.respond = () => ({ recent: [{ id: 'old', name: 'Older preview', agent: 'codex', updatedAtMs: 42 }] })
    await page.getByRole('button', { name: /^Recent sessions for/ }).click()
    const preview = page.getByText('Older preview', { exact: true })
    await preview.waitFor()
    await page.clock.setFixedTime(new Date(Date.now() + 180000))
    await preview.click()
    await page.getByText(/Refresh recent sessions/).waitFor()
    assert.deepEqual(cursors(f), [])
  })
}
