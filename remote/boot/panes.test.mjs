import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const bundle = await build({ entryPoints: [fileURLToPath(new URL('./panes.mjs', import.meta.url))],
  platform: 'node', bundle: true, format: 'cjs', write: false })
const out = {}
new Function('module', 'require', bundle.outputFiles[0].text)(out, createRequire(import.meta.url))
const { createPanes } = out.exports
const active = () => true
const rule = '─'.repeat(78)
const render = (agent, text = '') => '\x1b[?2004h\x1b[2J\x1b[H' + (agent === 'codex'
  ? '› ' + text + '\r\n  95% context left\x1b[1;3H'
  : rule + '\r\n❯ ' + text + '\r\n' + rule + '\r\n? for shortcuts\x1b[2;3H')
async function fixture(t, agent, redraw) {
  const writes = []
  const api = createPanes([{ terminalId: 'p', workspaceId: 'w', workspaceName: 'Test',
    agentId: agent, cols: 80, rows: 10, name: 'Test pane' }], async (id, spawn, str) => {
    assert.equal(id, 'p')
    assert.equal(spawn, 'spawn')
    writes.push(str)
    if (str !== '\r') feed(redraw ?? render(agent, 'hello'))
  })
  t.after(api.close)
  const feed = str => api.onData('p', 'spawn', Buffer.from(str))
  feed(render(agent))
  api.ready('p', 'spawn')
  const pane = () => api.watch({}, active)[0].workspaces[0].panes[0]
  for (let n = 0; n < 100 && !pane().action; n++) await sleep(10)
  const { action, generation } = pane()
  assert.ok(action, agent)
  const request = { id: '1', op: 'prompt.send', text: 'hello', action, generation, workspaceId: 'w', paneId: 'p' }
  return { api, request, feed, writes, pane }
}
for (const agent of ['codex', 'claude-code']) {
  test('boot panes verify readback for ' + agent, async t => {
    const { api, request, writes } = await fixture(t, agent)
    assert.deepEqual(await api.execute(request, active), { id: '1' })
    assert.deepEqual(writes, ['\x1b[200~hello\x1b[201~', '\r'])
    assert.ok((await api.execute(request, active)).error)
  })
}
test('admin operations are refused before sign-in and nothing is typed', async t => {
  const { api, request, writes } = await fixture(t, 'claude-code')
  for (const op of ['admin.answer', 'admin.deny', 'admin.end']) {
    const reply = await api.execute({ ...request, op, admin: { handle: 'h', password: 'made up' } }, active)
    assert.ok(reply.error)
    assert.ok(!JSON.stringify(reply).includes('made up'))
  }
  assert.equal(api.watch({}, active)[0].admin, undefined)
  assert.deepEqual(writes, [])
})
test('boot panes distinguish Claude inverse cursor placeholder from typed text', async t => {
  const { feed, pane } = await fixture(t, 'claude-code')
  const suggestion = prefix => render('claude-code', prefix + '\x1b[7mT\x1b[0;2mry "fix lint errors"\x1b[0m')
  feed(suggestion(''))
  for (let i = 0; i < 100 && !pane().action; i++) await sleep(10)
  assert.ok(pane().action)
  feed(suggestion('X'))
  await sleep(50)
  assert.equal(pane().input, 'wait')
  feed(render('claude-code', '\x1b[7mP\x1b[0;2mress up to edit queued messages\x1b[0m'))
  await sleep(50)
  assert.equal(pane().input, 'wait')
})
test('boot panes recognise the message field under a session title with wide characters', async t => {
  const { feed, pane } = await fixture(t, 'claude-code')
  for (const title of [' How many more open box or stuff to do is… ', ' 進行状況 more open box or stuff to do is… ']) {
    feed('\x1b[2J\x1b[Hnot a prompt')
    for (let i = 0; i < 100 && pane().action; i++) await sleep(10)
    assert.ok(!pane().action)
    const width = [...title].reduce((n, c) => n + (c > '\u3000' ? 2 : 1), 0)
    feed('\x1b[?2004h\x1b[2J\x1b[H' + title + '─'.repeat(78 - width) + '\r\n❯ \r\n' + rule + '\r\n? for shortcuts\x1b[2;3H')
    for (let i = 0; i < 100 && !pane().action; i++) await sleep(10)
    assert.ok(pane().action, title)
  }
})
test('boot panes refuse unverified requests before writing', async t => {
  const { api, request, writes, feed } = await fixture(t, 'codex')
  for (const change of [{ op: 'menu.key' }, { text: 'a\nb' }, { text: '!shell' }, { text: ' !shell' }, { text: '/model' },
    { text: 'a\x1b' }, { action: 'x' }, { generation: 'x' }, { workspaceId: 'x' }, { attachments: [] }])
    assert.ok((await api.execute({ ...request, ...change }, active)).error)
  feed('x')
  assert.ok((await api.execute(request, active)).error)
  assert.deepEqual(writes, [])
})
const dialog = selected => '\x1b[2J\x1b[H' + rule + '\r\nDo you want to proceed?\r\n' +
  ['1. Yes', '2. No'].map((row, i) => (i === selected ? '❯ ' : '  ') + row).join('\r\n') + '\r\n\r\nEsc to cancel · Tab to amend'
test('boot panes answer an approval only with confirmed keys on the exact screen', async t => {
  const { api, request, writes, feed, pane } = await fixture(t, 'claude-code')
  assert.equal(pane().menu, undefined)
  feed(dialog(0))
  for (let n = 0; n < 100 && !pane().menu; n++) await sleep(10)
  const first = pane().menu
  assert.equal(first.held, 'request')
  assert.equal(first.confirm, true)
  const { generation, workspaceId, paneId } = request
  const base = { op: 'menu.key', agent: 'claude-code', generation, workspaceId, paneId, menu: first.id, view: first.view }
  const press = change => api.execute({ ...base, id: '2', ...change }, active)
  for (const change of [{ key: 'enter' }, { key: 'escape' }, { key: 'left' }, { key: 'space', confirmed: true },
    { key: 'constructor' }, { text: '1', confirmed: true }, { key: 'up', text: '1' }, { key: 'up', menu: 'x' },
    { key: 'enter', confirmed: true, view: 'x' }, { key: 'pageUp' }, { key: 'up', generation: 'x' }]) {
    const reply = await press(change)
    assert.ok(reply.error, JSON.stringify(change))
    assert.equal(reply.delivery, 'unsent')
  }
  assert.deepEqual(writes, [])
  const moving = press({ key: 'down' })
  await sleep(20)
  feed(dialog(1))
  const moved = await moving
  assert.equal(moved.menu.id, first.id)
  assert.notEqual(moved.menu.view, first.view)
  assert.match(moved.output, /❯ 2\. No/)
  // Consent to the first choice does not carry over to the second.
  assert.ok((await press({ key: 'enter', confirmed: true })).error)
  assert.deepEqual(writes, ['\x1b[B'])
  const answered = press({ key: 'enter', confirmed: true, view: moved.menu.view })
  await sleep(20)
  feed(render('claude-code'))
  assert.equal((await answered).menu, undefined)
  assert.deepEqual(writes, ['\x1b[B', '\r'])
})
test('boot panes offer only a confirmed Esc on an unknown screen, and not while starting', async t => {
  const { feed, pane } = await fixture(t, 'claude-code')
  feed('\x1b[2J\x1b[HSomething nobody has seen before')
  await sleep(100)
  assert.equal(pane().menu, undefined)
  await sleep(1600)
  assert.equal(pane().menu.held, 'other')
})
for (const scenario of ['replaced', 'disconnect', 'exit', 'mismatch', 'close']) {
  test('boot panes withhold Enter on ' + scenario, async t => {
    const redraw = scenario === 'replaced' ? '\x1b[2J\x1b[HAllow command?\r\n› Yes\r\n  No'
      : scenario === 'mismatch' ? render('codex', 'different') : undefined
    const { api, request, writes } = await fixture(t, 'codex', redraw)
    let connected = true
    const response = api.execute(request, () => connected)
    if (scenario === 'exit') api.onExit('p', 'spawn')
    if (scenario === 'close') api.close()
    if (scenario === 'disconnect') connected = false
    assert.ok((await response).error)
    assert.equal(writes.length, 1)
  })
}
test('boot panes scope live output and history', async t => {
  const { api, request, feed } = await fixture(t, 'codex')
  feed('\x1b[H' + 'older text\r\n'.repeat(25))
  const q = { ...request, text: 'live', op: 'watch' }
  let frame
  for (let n = 0; n < 100 && !frame?.olderOutput; n++) {
    await sleep(10)
    frame = api.watch(q, active)[1]
  }
  assert.ok(frame.olderOutput)
  assert.match((await api.execute({ ...q, op: 'pane.read', offset: frame.olderOutput }, active)).scrollback, /older text/)
  assert.equal(api.watch({ ...q, generation: 'bad' }, active).length, 1)
  assert.equal(api.watch(q, () => false).length, 0)
})

test('rollback parser uses the attached dimensions for the first replay', async t => {
  const api = createPanes([{ terminalId: 'p', workspaceId: 'w', workspaceName: 'Test',
    agentId: 'codex', cols: 100, rows: 35, name: 'Test pane' }], assert.fail)
  t.after(api.close)
  api.onAttach('p', 'same', 49, 14)
  api.onData('p', 'same', Buffer.from('\x1b[2J\x1b[H' + 'x'.repeat(49) + 'rolled'))
  api.ready('p', 'same')
  const generation = api.watch({}, active)[0].workspaces[0].panes[0].generation
  const screen = () => api.watch({ workspaceId: 'w', paneId: 'p', text: 'live', generation }, active)[1].output
  for (let n = 0; n < 100 && !screen().includes('rolled'); n++) await sleep(10)
  const rows = screen().split('\n')
  assert.equal(rows.length, 14)
  assert.equal(rows[1], 'rolled')
  assert.throws(() => api.onAttach('p', 'same', 100, 35))
})
