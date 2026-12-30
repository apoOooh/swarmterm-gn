import assert from 'node:assert/strict'

const tool = (key, text, activity) => ({ key, role: 'tool', text, activity })
const call = (key, name) => tool(key, '→ ' + name, { kind: 'tool', action: 'call', name })
const result = (key, action = 'result') => tool(key, '← tool ' + action, { kind: 'tool', action })
const agent = (key, name, state, action = 'update') =>
  tool(key, 'Fallback text', { kind: 'subagent', action, name, state })
const content = (messages, older) => ({ found: true, truncated: false, messages, older })
const push = (f, messages, older) =>
  f.push({ id: 'content', target: 'w/p', generation: 'g1', page: content(messages, older) })
const tools = (start, length) => Array.from({ length }, (_, i) => call(String(start + i), 'Read ' + (start + i)))
const settle = (page) => page.evaluate(() => new Promise((resolve) =>
  requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))))
const top = (locator) => locator.evaluate((el) =>
  el.getBoundingClientRect().top - el.closest('.thread').getBoundingClientRect().top)
const groups = (page) => page.locator('.thread-content > details[data-message]')
const following = { role: 'assistant', key: 'after', text: 'Further context. '.repeat(180) }

async function pin(page, locator, below = false) {
  await locator.evaluate((el, below) => {
    const thread = el.closest('.thread')
    const rect = el.getBoundingClientRect()
    thread.scrollTop += (below ? rect.bottom + 2 : rect.top + 8) - thread.getBoundingClientRect().top
  }, below)
  await settle(page)
}

async function open(f, messages, older) {
  f.content = (_, data) => ({ ...data, page: content(messages, older) })
  await f.page.getByText('Remote access', { exact: true }).click()
  await f.page.locator('.thread-content > [data-message]').first().waitFor()
}

export function registerActivity(mobile) {
  mobile('working bubble follows agent state without moving a reader in history', async f => {
    const { page } = f
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await open(f, [following])
    const thread = page.locator('.thread')
    const dots = thread.getByRole('status', { name: 'Working' })
    const pane = f.snapshot.workspaces[0].panes[1]
    await thread.evaluate(el => { el.scrollTop = 0 })
    await settle(page)
    for (const status of ['working', 'blocked', 'working', 'idle']) {
      pane.status = status
      await f.push(f.snapshot)
      await dots.waitFor({ state: status === 'working' ? 'visible' : 'detached' })
      if (status === 'working') {
        assert.equal(await dots.locator('i').count(), 3)
        assert.equal(await dots.evaluate(el => el.getAnimations({ subtree: true }).length), 0)
      }
      await settle(page)
      assert.equal(await thread.evaluate(el => el.scrollTop), 0)
    }
  })

  mobile('activity folds ten calls and results into one accessible summary with errors', async (f) => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 640 })
    const names = ['Read', 'Glob', 'Grep', 'Read', 'Bash', 'Edit', 'Grep', 'Read', 'Read', 'Bash']
    const messages = names.flatMap((name, i) => [call('c' + i, name), result('r' + i, i === 6 ? 'error' : 'result')])
    await open(f, messages)
    const group = groups(page)
    assert.equal(await group.count(), 1)
    assert.equal(await group.getAttribute('open'), null)
    assert.equal(await group.locator('ol, [data-tool]').count(), 0)
    const summary = group.locator('summary')
    assert.match(await summary.innerText(), /10 tool calls/)
    assert.match(await summary.innerText(), /1 error/)
    assert.ok((await summary.boundingBox()).height >= 44)
    await summary.focus()
    await page.keyboard.press('Enter')
    await page.locator('.thread-content > details[open] ol').waitFor()
    assert.deepEqual(await group.locator('[data-action="call"]').allTextContents(), names)
    assert.equal(await group.locator('[data-action="error"]').count(), 1)
    assert.match(await group.innerText(), /9 results returned/)
    assert.match(await group.innerText(), /Grep/)
    assert.match(await group.innerText(), /Edit/)
    assert.ok(await page.locator('.thread').evaluate((el) => el.scrollWidth <= el.clientWidth))
    await page.keyboard.press('Space')
    assert.equal(await group.getAttribute('open'), null)
    await group.locator('ol').waitFor({ state: 'detached' })
  })

  mobile('activity keeps agent names and actual states in the chat between separate runs', async (f) => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 640 })
    const long = 'horizontal_'.repeat(8)
    const requested = agent('a', 'map_reader', 'requested', 'spawn')
    await open(f, [
      call('one', 'Grep'), requested, call('two', 'Read'), result('r'),
      agent('b', 'map_reader', 'started'),
      agent('c', 'Inspect keyboard behavior', 'waiting'),
      agent('d', long, 'requested', 'followup'),
      agent('e', 'Code review', 'failed'),
      agent('f', undefined, 'stopped'),
      agent('g', 'map_reader', 'completed'), agent('h', 'map_reader', 'completed'),
      call('three', 'Edit'), { ...requested, key: 'u', role: 'user', text: 'Keep going' },
      call('four', 'Shell'), { key: 'm', role: 'assistant', text: '**Ready**' }, call('five', 'Test'),
    ])
    const events = page.locator('.thread-content > .subagent-event[data-message]')
    assert.equal(await events.count(), 8)
    assert.deepEqual(await events.locator('bdi').allTextContents(),
      ['map_reader', 'map_reader', 'Inspect keyboard behavior', long, 'Code review', 'map_reader', 'map_reader'])
    assert.deepEqual(await events.locator('.subagent-meta > span + span').allTextContents(),
      ['Requested', 'Started', 'Waiting for background work', 'Requested', 'Failed', 'Stopped', 'Completed', 'Completed'])
    assert.match(await events.nth(3).innerText(), /follow-up/)
    assert.equal(await page.getByText('Fallback text').count(), 0)
    assert.equal(await groups(page).count(), 5)
    assert.equal(await groups(page).locator('summary').filter({ hasText: '1 tool call' }).count(), 5)
    assert.equal(await page.locator('.thread .user > div').textContent(), 'Keep going')
    assert.equal(await page.locator('.thread .assistant strong').textContent(), 'Ready')
    assert.ok(await page.locator('.thread').evaluate((el) => el.scrollWidth <= el.clientWidth))
  })

  mobile('activity accepts legacy markers and leaves unknown text inert in a read-only preview', async (f) => {
    const { page } = f
    const raw = '**literal** <img src="/inert.png"> [link](https://example.invalid/) ' + 'x'.repeat(120)
    f.respond = (q) => q.op === 'session.list'
      ? { recent: [{ id: 'a', name: 'Old chat', agent: 'claude-code', updatedAtMs: 42 }] }
      : { page: content([
        tool('1', '← tool error'), tool('2', '← tool result'),
        { key: '3', text: 'A new turn', role: 'assistant' },
        tool('4', '→ Agent'), tool('5', '← tool result'), tool('6', '→ Read'), tool('7', '← tool error'),
        tool('8', raw), tool('9', '← tool error detail'),
      ]) }
    await page.setViewportSize({ width: 320, height: 640 })
    await page.getByRole('button', { name: /^Recent sessions for/ }).click()
    await page.getByText('Old chat', { exact: true }).click()
    await page.getByText('Read only', { exact: true }).waitFor()
    const summary = groups(page).locator('summary')
    assert.equal(await summary.count(), 2)
    assert.match(await summary.first().innerText(), /2 tool results/)
    assert.match(await summary.last().innerText(), /2 tool calls/)
    assert.equal(await summary.filter({ hasText: '1 error' }).count(), 2)
    await summary.last().tap()
    await groups(page).last().locator('pre').first().waitFor()
    assert.deepEqual(await groups(page).locator('pre').allTextContents(), [raw, '← tool error detail'])
    assert.equal(await page.locator('.thread img, .thread a, .thread strong, .subagent-event, textarea').count(), 0)
    assert.ok(await page.locator('.thread').evaluate((el) => el.scrollWidth <= el.clientWidth))
  })

  mobile('activity shows only a live positive Claude count without shrinking header actions', async (f) => {
    const { page, snapshot } = f
    const pane = snapshot.workspaces[0].panes[1]
    await page.setViewportSize({ width: 320, height: 640 })
    Object.assign(pane, { agent: 'claude-code', status: 'working', subagents: 2 })
    await f.push(snapshot)
    await page.locator('.workspace-directory').getByText('2 subagents').waitFor()
    await open(f, [agent('a', 'Reader', 'started')])
    await page.getByRole('button', { name: 'Show session controls' }).click()
    const header = page.locator('header')
    await header.getByText('2 subagents').waitFor()
    for (const [width, height] of [[320, 640], [844, 390], [1152, 850]]) {
      await page.setViewportSize({ width, height })
      await settle(page)
      assert.ok(await header.evaluate((el) => el.scrollWidth <= el.clientWidth))
      assert.ok((await header.locator('.title').boundingBox()).width >= 90)
      for (const name of ['Back to workspaces', 'New session']) {
        const box = await page.locator('.session-controls').getByRole('button', { name, exact: true }).boundingBox()
        assert.ok(box.width >= 44 && box.height >= 44)
      }
    }
    for (const [agent, subagents, status] of [['claude-code', 1, 'idle'], ['claude-code', 0, 'working'],
      ['codex', 3, 'idle'], ['claude-code', undefined, 'working']]) {
      Object.assign(pane, { agent, subagents, status })
      await f.push(snapshot)
      await header.locator('[data-state="' + status + '"]').waitFor()
      assert.deepEqual(await header.getByText(/subagent/).allTextContents(), subagents === 1 ? ['1 subagent'] : [])
    }
  })

  mobile('activity expansion at the bottom reveals the first tools and pauses following new calls', async (f) => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 640 })
    await open(f, [{ role: 'assistant', key: 'a', text: 'Context. '.repeat(130) }, ...tools(1, 25)])
    const summary = groups(page).locator('summary')
    await summary.tap()
    await page.locator('.latest').waitFor()
    const first = page.locator('[data-tool="1"]')
    const y = await top(first)
    const height = await page.locator('.thread').evaluate((el) => el.clientHeight)
    assert.ok(await top(summary) >= 0 && y > 0 && y + 28 <= height)
    await push(f, tools(25, 4))
    await summary.filter({ hasText: '28 tool calls' }).waitFor()
    assert.ok(Math.abs(await top(first) - y) < 2)
    await first.waitFor()
    await summary.tap()
    await page.locator('.latest').waitFor({ state: 'hidden' })
    await push(f, tools(28, 4))
    await summary.filter({ hasText: '31 tool calls' }).waitFor()
    assert.equal(await groups(page).getAttribute('open'), null)
    assert.ok(await page.locator('.thread').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 2))
  })

  mobile('activity keeps long collapsed runs out of the DOM across watches and a prepend', async (f) => {
    const { page } = f
    f.respond = () => ({ page: content(tools(1, 60)) })
    await open(f, tools(61, 60), 'before-61')
    const summary = groups(page).locator('summary')
    for (const start of [120, 179, 238]) {
      await push(f, tools(start, 60))
      await summary.filter({ hasText: (start - 1) + ' tool calls' }).waitFor()
      assert.equal(await groups(page).locator('ol, [data-tool]').count(), 0)
    }
    await page.getByRole('button', { name: 'Earlier messages' }).tap()
    await summary.filter({ hasText: '297 tool calls' }).waitFor()
    assert.equal(await groups(page).locator('ol, [data-tool]').count(), 0)
    await summary.tap()
    await page.locator('[data-tool="297"]').waitFor()
    assert.equal(await groups(page).locator('[data-tool]').count(), 297)
  })

  mobile('activity pins an expanded tool during a delayed prepend, a watch and a reconnect', async (f) => {
    const { page } = f
    const request = Promise.withResolvers()
    f.respond = (q) => { request.resolve(q) }
    await open(f, tools(11, 42), 'before-11')
    const group = groups(page)
    await group.locator('summary').tap()
    await page.getByRole('button', { name: 'Earlier messages' }).tap()
    const read = await request.promise
    assert.equal(read.before, 'before-11')
    // The first visible item has the same message key as the disclosure.
    // After prepending it will sit in the middle of the expanded list.
    const anchor = page.locator('[data-tool="11"]')
    await pin(page, anchor)
    const y = await top(anchor)
    assert.ok(Math.abs(y + 8) < 2)
    await push(f, tools(43, 16))
    await group.locator('summary').filter({ hasText: '48 tool calls' }).waitFor()
    await f.push({ id: read.id, page: content(tools(1, 10)) })
    await group.locator('summary').filter({ hasText: '58 tool calls' }).waitFor()
    assert.equal(await group.getAttribute('data-message'), '11')
    assert.ok(Math.abs(await top(anchor) - y) < 2)
    f.content = (_, data) => ({ ...data, page: content(tools(45, 15)) })
    f.disconnect()
    await page.getByText(/Connecting to PC/).waitFor()
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await group.locator('summary').filter({ hasText: '59 tool calls' }).waitFor()
    await anchor.waitFor()
    assert.ok(Math.abs(await top(anchor) - y) < 2)
    assert.equal(f.requests.filter((q) => q.op === 'thread.get').length, 1)
  })

  mobile('activity keeps the tail open when a history gap closes', (f) => closeGap(f, false))
  mobile('activity merges two open runs and keeps the focused summary usable', (f) => closeGap(f, true))

  mobile('activity preserves both same-name failures and the pinned second event on prepend', async (f) => {
    const { page } = f
    const request = Promise.withResolvers()
    f.respond = (q) => { request.resolve(q) }
    await open(f, [agent('second', 'Review', 'failed'), following], 'older')
    const second = page.locator('.thread-content > [data-message="second"]')
    await pin(page, second)
    const read = await request.promise
    const y = await top(second)
    assert.ok(Math.abs(y + 8) < 2)
    await f.push({ id: read.id, page: content([...tools(1, 5), agent('first', 'Review', 'failed')]) })
    await page.locator('.thread-content > [data-message="first"]').waitFor()
    assert.equal(await page.locator('.subagent-event[data-state="failed"]').count(), 2)
    assert.ok(Math.abs(await top(second) - y) < 2)
  })

  for (const below of [false, true]) {
    const edge = below ? 'bottom padding' : 'anonymous result count'
    mobile('activity pins the reader at the ' + edge + ' when delayed history joins open runs', async (f) => {
      const { page } = f
      await open(f, [...tools(1, 12), result('left')])
      await groups(page).locator('summary').tap()
      await page.locator('[data-tool="left"]').waitFor()
      const request = Promise.withResolvers()
      f.respond = (q) => { request.resolve(q) }
      await push(f, [...tools(36, 12), result('right'), following], 'gap')
      const read = await request.promise
      await page.getByRole('button', { name: 'Load missing messages' }).waitFor()
      const tail = groups(page).last()
      await tail.locator('summary').tap()
      await pin(page, tail.locator('[data-tool="right"]'), below)
      const after = page.locator('.thread-content > [data-message="after"]')
      const y = await top(after)
      const bottom = await tail.evaluate((el) =>
        el.getBoundingClientRect().bottom - el.closest('.thread').getBoundingClientRect().top)
      assert.ok(below ? bottom > 0 && bottom < 7 : bottom > 20 && bottom < 35)
      await f.push({ id: read.id, page: content([result('left'), ...tools(13, 23)]) })
      await groups(page).getByText('2 results returned').waitFor()
      assert.ok(Math.abs(await top(after) - y) < 2)
    })
  }

  async function closeGap(f, bothOpen) {
    const { page } = f
    await open(f, tools(1, 2))
    if (bothOpen) {
      await groups(page).locator('summary').tap()
      await page.locator('[data-tool="2"]').waitFor()
    }
    const request = Promise.withResolvers()
    f.respond = (q) => { request.resolve(q) }
    await push(f, tools(8, 3), 'gap')
    const read = await request.promise
    assert.equal(read.before, 'gap')
    await page.getByRole('button', { name: 'Load missing messages' }).waitFor()
    assert.equal(await groups(page).count(), 2)
    const tail = groups(page).last().locator('summary')
    await tail.focus()
    await page.keyboard.press('Enter')
    await page.locator('[data-tool="10"]').waitFor()
    await f.push({ id: read.id, page: content(tools(2, 6)) })
    await tail.filter({ hasText: '10 tool calls' }).waitFor()
    assert.equal(await groups(page).count(), 1)
    assert.equal(await page.locator('details[open] [data-tool]').count(), 10)
    assert.ok(await tail.evaluate((el) => document.activeElement === el))
    await page.keyboard.press('Space')
    await push(f, tools(9, 6))
    await tail.filter({ hasText: '14 tool calls' }).waitFor()
    assert.equal(await groups(page).getAttribute('open'), null)
    assert.ok(await tail.evaluate((el) => document.activeElement === el))
  }
}
