import assert from 'node:assert/strict'

const content = (messages, older) => ({ found: true, truncated: false, messages, older })
const row = (key, name, fields = {}, action = 'call') => ({
  key, role: 'tool', text: action === 'call' ? '→ ' + name : '← tool ' + action,
  activity: { kind: 'tool', action, ...(action === 'call' ? { name } : {}), detail: 'handle-' + key, ...fields },
})
const push = (f, messages, older) =>
  f.push({ id: 'content', target: 'w/p', generation: 'g1', page: content(messages, older) })
const block = (kind, label, text, fields) => ({ kind, label, text, ...fields })
const shell = { name: 'Bash', state: 'error', input: [
  block('command', 'Command', 'npm test -- --run'), block('field', 'Description', 'Run the tests'),
], result: [
  block('field', 'Exit code', '1'),
  block('output', 'Output', '<img src="/inert.png"> **raw**\n' + 'long'.repeat(200), { omitted: 1234 }),
] }
const edit = { name: 'Edit', state: 'ok', input: [
  block('field', 'Path', 'C:/work/src/app.ts'),
  block('diff', 'Changes', '@@ -1,2 +1,2 @@\n same\n-old\n+new\n'),
], result: [block('note', undefined, 'Image · image/png · 2 KB')] }
const rows = [
  row('a', 'Bash', { summary: 'npm test -- --run ' + 'x'.repeat(90) }),
  row('b', 'Edit', { summary: 'src/app.ts' }),
  row('ra', '', {}, 'result'), row('rb', '', { summary: 'Exit code 1' }, 'error'),
]

async function open(f, messages = rows, older) {
  await f.page.setViewportSize({ width: 320, height: 640 })
  f.content = (_, data) => ({ ...data, page: content(messages, older) })
  await f.page.getByText('Remote access', { exact: true }).click()
  await f.page.locator('.tool-group > summary').first().tap()
  await f.page.locator('[data-tool]').first().waitFor()
}
const entry = (page, key) => page.locator('[data-tool="' + key + '"] > button')
const details = (f) => f.requests.filter((q) => q.op === 'tool.get')

export function registerTools(mobile) {
  mobile('tool rows summarize, expand to formatted inert content and collapse by keyboard', async (f) => {
    const { page } = f
    const images = []
    page.on('request', (r) => r.url().endsWith('/inert.png') && images.push(r.url()))
    f.respond = (q) => ({ tool: q.detail === 'handle-a' ? shell : edit })
    await open(f)
    const first = entry(page, 'a')
    assert.match(await first.innerText(), /Bash\s+npm test -- --run/)
    assert.match(await entry(page, 'rb').innerText(), /Tool error\s+Exit code 1/)
    assert.match(await page.locator('.tool-group').innerText(), /1 result returned/)
    assert.equal(details(f).length, 0)
    const box = await first.boundingBox()
    assert.ok(box.height >= 44 && box.width <= 320)
    await first.tap()
    const panel = page.locator('[data-tool="a"] .tool-detail')
    await panel.getByText('Failed', { exact: true }).waitFor()
    assert.equal(await first.getAttribute('aria-expanded'), 'true')
    assert.equal(await first.getAttribute('aria-controls'), await panel.getAttribute('id'))
    assert.equal(await panel.locator('pre').first().textContent(), 'npm test -- --run')
    assert.ok((await panel.locator('pre').last().textContent()).startsWith('<img src="/inert.png"> **raw**'))
    assert.match(await panel.innerText(), /1,234 characters not shown/)
    assert.equal(await panel.getByRole('button', { name: 'Copy', exact: true }).count(), 2)
    assert.equal(await panel.locator('img, strong').count(), 0)
    for (const pre of await panel.locator('pre').all())
      assert.ok(await pre.evaluate((el) => el.scrollWidth <= el.clientWidth))
    await entry(page, 'b').focus()
    await page.keyboard.press('Enter')
    const diff = page.locator('[data-tool="b"] .tool-detail')
    await diff.getByText('Image · image/png · 2 KB').waitFor()
    assert.equal(await diff.locator('[data-diff="removed"]').textContent(), '-old\n')
    assert.equal(await diff.locator('[data-diff="added"]').textContent(), '+new\n')
    assert.ok(await page.locator('.thread').evaluate((el) => el.scrollWidth <= el.clientWidth))
    await page.keyboard.press('Space')
    await diff.waitFor({ state: 'detached' })
    assert.equal(await entry(page, 'b').getAttribute('aria-expanded'), 'false')
    assert.deepEqual(details(f).map(({ id, ...q }) => q), ['a', 'b'].map((key) => (
      { op: 'tool.get', detail: 'handle-' + key, workspaceId: 'w', paneId: 'p', generation: 'g1' })))
    assert.deepEqual(images, [])
  })

  mobile('open tool rows survive updates and earlier pages, and a waiting call gets its result', async (f) => {
    const { page } = f
    let finished = false
    const paging = Promise.withResolvers()
    f.respond = (q) => q.op === 'thread.get' ? paging.resolve(q)
      : { tool: finished ? shell : { ...shell, state: 'pending', result: [] } }
    await open(f, rows, 'older')
    await entry(page, 'a').tap()
    const panel = page.locator('[data-tool="a"] .tool-detail')
    await panel.getByText('No result recorded yet.').waitFor()
    await entry(page, 'a').focus()
    const focused = () => entry(page, 'a').evaluate((el) => document.activeElement === el)
    const visible = () => entry(page, 'a').evaluate((el) => {
      const row = el.getBoundingClientRect(), view = el.closest('.thread').getBoundingClientRect()
      return row.top >= view.top && row.bottom <= view.bottom
    })
    finished = true
    await push(f, [...rows, row('c', 'Read')], 'older')
    await panel.getByText('Failed', { exact: true }).waitFor()
    assert.ok(await visible() && await focused())
    await page.getByRole('button', { name: 'Earlier messages' }).tap()
    const { id } = await paging.promise
    await entry(page, 'a').focus()
    await f.push({ id, page: content([row('early', 'Read', { summary: 'src/first.ts' })]) })
    await entry(page, 'early').waitFor()
    assert.equal(await entry(page, 'a').getAttribute('aria-expanded'), 'true')
    assert.ok(await focused())
    await push(f, [...rows, row('c', 'Read'), row('d', 'Read')], 'older')
    await entry(page, 'd').waitFor()
    assert.ok(await panel.getByText('Failed', { exact: true }).isVisible())
    // A completed entry is not read again.
    await page.waitForTimeout(150)
    assert.equal(details(f).length, 2)
  })

  mobile('tool rows read one at a time, offer a retry and stay plain on older PCs', async (f) => {
    const { page } = f
    const waiting = []
    f.respond = (q) => { waiting.push(q) }
    const { detail: _, ...legacy } = row('old', 'Glob').activity
    await open(f, [...rows, { ...row('old', 'Glob'), activity: legacy }])
    assert.equal(await page.locator('[data-tool="old"] button').count(), 0)
    assert.equal(await page.locator('[data-tool="old"]').innerText(), 'Glob')
    await entry(page, 'a').tap()
    await entry(page, 'b').tap()
    await page.locator('[data-tool="b"]').getByText('Loading details…').waitFor()
    await page.waitForTimeout(100)
    assert.deepEqual(waiting.map((q) => q.detail), ['handle-a'])
    // Closing a row during its read must not block the next one.
    await entry(page, 'a').tap()
    await f.push({ id: waiting[0].id, tool: shell })
    while (waiting.length < 2) await page.waitForTimeout(20)
    await f.push({ id: waiting[1].id, error: 'Details unavailable.' })
    await page.getByRole('alert').getByText('Details unavailable.').waitFor()
    f.respond = () => ({ tool: { state: 'missing', input: [], result: [] } })
    await page.getByRole('button', { name: 'Try again' }).tap()
    assert.ok(await entry(page, 'b').evaluate((el) => document.activeElement === el))
    await page.getByText('No matching result was found', { exact: false }).waitFor()
    assert.equal(await page.locator('[data-tool="a"] .tool-detail').count(), 0)
  })

  mobile('a tool row cut off by a lost connection loads after reconnecting', async (f) => {
    const { page } = f
    const request = Promise.withResolvers()
    f.respond = (q) => { request.resolve(q) }
    await open(f)
    await entry(page, 'a').tap()
    await request.promise
    f.respond = () => ({ tool: shell })
    f.disconnect()
    await page.getByText(/Connecting to PC/).waitFor()
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await page.locator('[data-tool="a"] .tool-failed').waitFor()
    assert.equal(await page.locator('.tool-detail [role="alert"]').count(), 0)
  })

  mobile('a loaded tool row does not pull back a reader who scrolled away', async (f) => {
    const { page } = f
    const request = Promise.withResolvers()
    f.respond = (q) => { request.resolve(q) }
    await open(f, [{ role: 'user', key: 'intro', text: 'Context. '.repeat(400) }, ...rows])
    await entry(page, 'a').tap()
    const { id } = await request.promise
    const thread = page.locator('.thread')
    await thread.evaluate((el) => { el.scrollTop = 40 })
    await page.waitForTimeout(100)
    await f.push({ id, tool: shell })
    await page.locator('[data-tool="a"] .tool-failed').waitFor({ state: 'attached' })
    assert.equal(await thread.evaluate((el) => el.scrollTop), 40)
  })

  mobile('results of an earlier group open on their own in a recent preview', async (f) => {
    const { page } = f
    f.respond = (q) => q.op === 'session.list'
      ? { recent: [{ id: 'r', name: 'Old chat', agent: 'claude-code', updatedAtMs: 42 }] }
      : q.op === 'tool.get' ? { tool: { state: 'ok', result: edit.result } }
        : { page: content([row('ra', '', {}, 'result')]) }
    await page.getByRole('button', { name: /^Recent sessions for/ }).click()
    await page.getByText('Old chat', { exact: true }).click()
    await page.locator('.tool-group > summary').tap()
    await entry(page, 'ra').tap()
    await page.getByText('The call for this result was not found.').waitFor()
    const [{ id: _, ...q }] = details(f)
    assert.deepEqual(q, { op: 'tool.get', workspaceId: 'w', recentId: 'r', detail: 'handle-ra' })
  })
}
