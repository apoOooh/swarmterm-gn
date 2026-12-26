import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'

const bundle = await build({ entryPoints: [fileURLToPath(new URL('./runtime.mjs', import.meta.url))],
  platform: 'node', bundle: true, format: 'cjs', write: false })
const out = {}
new Function('module', 'require', bundle.outputFiles[0].text)(out, createRequire(import.meta.url))
const { startWorker } = out.exports
const pane = { terminalId: 'p', workspaceId: 'w', workspaceName: 'Demo', name: 'Saved', agentId: 'codex', cwd: 'C:\\demo', cols: 80, rows: 24, meta: { agentId: 'codex' } }
const panes = [pane]
const home = homedir()
const launches = [
  { agentId: 'claude-code', args: ['--permission-mode', 'default'], meta: { agentId: 'claude-code' } },
  { agentId: 'claude-code', accountId: 'work-id', label: 'Work', login: true, args: ['--permission-mode', 'default'], meta: { agentId: 'claude-code', accountId: 'work-id' } },
  { agentId: 'codex', args: ['-s', 'workspace-write'], meta: { agentId: 'codex' } },
]
const fail = () => assert.fail('Unexpected stop')
async function until(check) {
  for (let i = 0; i < 300; i++) {
    if (check()) return
    await sleep(10)
  }
  assert.fail('Worker did not recover')
}

/** A terminal host that keeps its sessions over a lost connection. */
function fakeHost() {
  const h = { running: new Map(), created: [], opens: 0, refuse: () => false, down: false, spawns: 0 }
  h.end = id => {
    const t = h.running.get(id)
    h.running.delete(id)
    h.events.onExit(id, t.spawnId)
  }
  h.open = async options => {
    h.opens++
    if (h.down) throw Error('No host')
    h.events = options
    return {
      fresh: async () => {
        await h.beforeList?.()
        return [...h.running.values()].filter(t => t.meta?.fresh)
      },
      attach: async t => { options.onAttach(t.terminalId, t.spawnId, 80, 24); return { spawnId: t.spawnId } },
      async ensure(p) {
        if (h.refuse(p)) throw Error('Refused')
        const old = h.running.get(p.terminalId)
        if (old) return { spawnId: old.spawnId }
        const t = { terminalId: p.terminalId, spawnId: String(++h.spawns), cwd: p.cwd, meta: p.meta }
        h.created.push(p)
        h.running.set(p.terminalId, t)
        return { spawnId: t.spawnId }
      },
      close() {}, drained: () => true,
    }
  }
  return h
}
/** A gateway link that records what the phone would see. */
function fakeLink() {
  const l = { closes: 0, connects: 0 }
  l.connect = api => {
    l.connects++
    l.api = api
    queueMicrotask(() => api.onStatus('online'))
    return { close() { l.closes++ } }
  }
  l.list = () => l.api.watch({}, () => true)[0]
  l.panes = () => l.list().workspaces.flatMap(w => w.panes.map(p => ({ ...p, workspace: w.id })))
  l.ask = q => l.api.execute({ id: 'q', ...q }, () => true)
  return l
}
function run(t, options, { down = false, ...extra } = {}) {
  const host = Object.assign(fakeHost(), { down }), link = fakeLink(), states = []
  const start = () => startWorker(options, s => states.push(s), fail, undefined,
    { interval: 5, open: host.open, connect: link.connect, ...extra })
  const worker = start()
  t.after(() => worker.close())
  return { host, link, states, worker, start }
}

test('a missing host directory keeps the link up without launching any host', async t => {
  const { host, link, states, worker } = run(t, { hostDir: null, panes: [], home })
  await until(() => states.includes('terminal host unavailable'))
  assert.equal(host.opens, 0)
  assert.deepEqual([link.connects, link.closes], [1, 0])
  assert.deepEqual(await worker.close(), [])
})

test('the link is up before the terminal host, stays up without it and needs one connection', async t => {
  const { host, link, states } = run(t, { panes, launches, home }, { down: true })
  await until(() => host.opens > 2)
  assert.equal(states.at(-1), 'terminal host unavailable')
  assert.equal(link.panes().length, 1)
  host.down = false
  await until(() => states.at(-1) === 'online')
  assert.deepEqual([link.connects, link.closes], [1, 0])
})

test('a silent host returning after disconnect restores the same saved process', async t => {
  const { host, link, states, worker } = run(t, { panes })
  await until(() => states.at(-1) === 'online')
  host.down = true
  host.events.onDisconnect()
  await until(() => states.at(-1) === 'terminal host unavailable')
  assert.match(link.list().note, /Terminal host unavailable/)
  assert.equal(link.panes()[0].phase, 'starting')
  let release
  host.beforeList = () => new Promise(resolve => { release = resolve })
  host.down = false
  await until(() => !!release)
  try {
    host.events.onExit('old', 'old')
    assert.equal(states.at(-1), 'terminal host unavailable')
    assert.match(link.list().note, /Terminal host unavailable/)
    assert.equal(link.panes()[0].phase, 'starting')
  } finally { release() }
  await until(() => states.at(-1) === 'online')
  assert.doesNotMatch(link.list().note, /unavailable/)
  assert.equal(host.created.length, 1)
  assert.deepEqual(await worker.close(), [{ terminalId: 'p', spawnId: '1' }])
})

test('a lost host connection is reopened and finds its sessions again', async t => {
  const { host, link, states } = run(t, { panes, launches, home })
  await until(() => states.at(-1) === 'online')
  const { created } = await link.ask({ op: 'workspace.create', workspaceId: 'recovery', agent: 'claude-code',
    account: link.list().launch.find(a => a.agent === 'claude-code').accounts[1].id })
  assert.ok(created)
  host.events.onDisconnect()
  await until(() => host.opens === 2 && states.at(-1) === 'online')
  const found = link.panes().find(p => p.id === created.paneId)
  assert.equal(found.workspace, created.workspaceId)
  assert.equal(found.phase, undefined)
  assert.equal(host.created.length, 2, 'nothing was started twice')
  assert.deepEqual([link.connects, link.closes], [1, 0])
})

test('saved sessions are retried past three attempts and again after they end', async t => {
  let refusals = 0
  const { host, link, states, worker } = run(t, { panes })
  host.refuse = () => ++refusals < 5
  await until(() => states.at(-1) === 'online')
  assert.ok(refusals >= 5)
  const first = link.panes()[0].generation
  host.end('p')
  await until(() => host.created.length === 2 && states.at(-1) === 'online')
  assert.notEqual(link.panes()[0].generation, first)
  assert.deepEqual([link.connects, link.closes], [1, 0])
  assert.deepEqual(await worker.close(), [{ terminalId: 'p', spawnId: '2' }])
})

test('a session the phone started and the desktop saved comes back as that one pane', async t => {
  const { host, link, states } = run(t, { panes, launches, home })
  const saved = pane
  // The host still runs it with the mark of the phone's start. The saved list has the same id without it.
  host.running.set(saved.terminalId, { terminalId: saved.terminalId, spawnId: '9', cwd: saved.cwd, meta: { ...saved.meta, fresh: { sessionId: 's' } } })
  await until(() => states.at(-1) === 'online')
  await new Promise(r => setTimeout(r, 100))
  assert.equal(link.panes().length, 1)
  assert.notEqual(link.panes()[0].phase, 'exited')
  assert.equal(host.created.length, 0, 'it was attached, not started again')
})

test('without any saved session a recovery session starts, the ones with a login first', async t => {
  const { host, link, states } = run(t, { panes: [], launches, home })
  await until(() => host.created.length)
  const [first] = host.created
  assert.deepEqual([first.agentId, first.meta.accountId, first.cwd, first.workspaceId], ['claude-code', 'work-id', home, 'recovery'])
  assert.deepEqual(first.args.slice(0, 3), ['--permission-mode', 'default', '--session-id'])
  assert.equal(first.args[3], first.meta.fresh.sessionId)
  assert.equal(states.at(-1), 'recovery')
  // One that ends at once gives way to the next, and does not pile up.
  host.end(first.terminalId)
  await until(() => host.created.length === 2)
  assert.deepEqual([host.created[1].agentId, host.created[1].meta.accountId], ['claude-code', undefined])
  host.end(host.created[1].terminalId)
  await until(() => host.created.length === 3)
  assert.equal(host.created[2].agentId, 'codex')
  assert.ok(!host.created[2].args.includes('--session-id') && !host.created[2].meta.fresh.sessionId)
  await until(() => link.panes().some(p => p.phase !== 'exited'))
  assert.equal(link.panes().length, 1)
})

test('recovery waits for the saved sessions and stays away while one lives', async t => {
  const { host, states } = run(t, { panes, launches, home }, { patience: 150 })
  await until(() => states.at(-1) === 'online')
  await sleep(200)
  assert.equal(host.created.length, 1)
  host.refuse = p => p.terminalId === 'p'
  host.end('p')
  await until(() => host.created.length === 2)
  assert.equal(host.created[1].workspaceId, 'recovery')
})

test('the phone starts only what the supervisor listed, where it already is', async t => {
  const { host, link, states } = run(t, { panes, launches, home })
  await until(() => states.at(-1) === 'online')
  const { launch, workspaces } = link.list()
  assert.deepEqual(launch.map(a => [a.agent, a.accounts.map(x => x.name)]),
    [['codex', ['Default']], ['claude-code', ['Default', 'Work']]])
  assert.ok(!JSON.stringify(link.list()).includes('work-id') && !JSON.stringify(link.list()).includes(home))
  assert.deepEqual(workspaces.map(w => [w.id, w.panes.length]), [['w', 1], ['recovery', 0]])
  const source = { workspaceId: 'w', paneId: 'p', generation: link.panes()[0].generation }
  const codex = launch[0].accounts[0].id
  const claude = launch[1].accounts[1].id
  for (const bad of [
    { op: 'session.create', ...source, agent: 'codex', account: claude },
    { op: 'session.create', ...source, agent: 'codex', account: 'work-id' },
    { op: 'session.create', ...source, generation: 'old', agent: 'codex', account: codex },
    { op: 'session.create', ...source, agent: 'codex', account: codex, text: 'name' },
    { op: 'session.create', ...source, agent: 'codex', account: codex, cwd: 'C:\\' },
    { op: 'session.create', ...source, agent: 'claude-code', pool: 'x', poolRevision: 'y' },
    { op: 'workspace.create', workspaceId: 'other', agent: 'codex', account: codex },
    { op: 'workspace.create', workspaceId: 'w', agent: 'codex', account: codex, text: '..\\x' },
    { op: 'workspace.create', workspaceId: 'w', agent: 'codex' },
  ]) {
    const reply = await link.ask(bad)
    assert.ok(reply.error && reply.delivery === 'unsent' && !reply.created, JSON.stringify(bad))
  }
  assert.equal(host.created.length, 1)
  const one = await link.ask({ op: 'session.create', ...source, agent: 'claude-code', account: claude })
  assert.equal(one.created.workspaceId, 'w')
  assert.deepEqual([host.created[1].cwd, host.created[1].meta.accountId], [pane.cwd, 'work-id'])
  // The workspace's own account: the source pane has the default profile.
  const own = await link.ask({ op: 'session.create', ...source, agent: 'codex', account: 'workspace' })
  assert.ok(own.created)
  const named = await link.ask({ op: 'workspace.create', workspaceId: 'w', agent: 'codex', account: codex, text: ' Fix ' })
  const group = link.list().workspaces.find(w => w.id === named.created.workspaceId)
  assert.deepEqual([group.name, group.panes[0].id], ['Fix', named.created.paneId])
})

test('a launch that fails leaves no pane, and at most 16 new sessions live', async t => {
  const { host, link, states } = run(t, { panes, launches, home })
  await until(() => states.at(-1) === 'online')
  const ask = () => link.ask({ op: 'workspace.create', workspaceId: 'recovery', agent: 'codex', account: link.list().launch[0].accounts[0].id })
  host.refuse = () => true
  assert.match((await ask()).error, /Could not start/)
  assert.equal(link.panes().length, 1)
  host.refuse = () => false
  for (let i = 0; i < 16; i++) assert.ok((await ask()).created)
  assert.match((await ask()).error, /Too many/)
  // An ended one makes room.
  host.end(host.created.at(-1).terminalId)
  assert.ok((await ask()).created)
  assert.equal(link.panes().length, 17)
})

test('a new worker attaches to the sessions the last one started', async t => {
  const { host, link, states, worker, start } = run(t, { panes, launches, home })
  await until(() => states.at(-1) === 'online')
  const { created } = await link.ask({ op: 'workspace.create', workspaceId: 'recovery', agent: 'codex', text: 'Fix', account: link.list().launch[0].accounts[0].id })
  const drained = await worker.close()
  assert.deepEqual(drained.map(p => p.terminalId).sort(), ['p', created.paneId].sort())
  const next = start()
  t.after(() => next.close())
  await until(() => link.panes().length === 2 && link.panes().every(p => !p.phase))
  assert.ok(link.list().workspaces.some(w => w.id === created.workspaceId && w.name === 'Fix'))
  assert.equal(host.created.length, 2)
  assert.deepEqual(new Set((await next.close()).map(p => p.spawnId)), new Set(drained.map(p => p.spawnId)))
})

test('a worker that never reached its host started nothing', async () => {
  const link = fakeLink()
  const worker = startWorker({ panes }, () => {}, fail, undefined,
    { interval: 5, connect: link.connect, open: async () => { throw Error('No host') } })
  await sleep(30)
  assert.deepEqual(await worker.close(), [])
  assert.equal(link.closes, 1)
})

for (const drained of [true, false]) {
  test('boot runtime drains a delayed create on shutdown, verified=' + drained, async () => {
    const controller = new AbortController()
    const pending = Promise.withResolvers()
    const started = Promise.withResolvers()
    let closed = false
    const link = fakeLink()
    const worker = startWorker({ panes }, () => {}, fail, controller.signal, {
      async open() {
        return {
          fresh: async () => [],
          ensure() { started.resolve(); return pending.promise },
          close() { closed = true }, drained: () => drained,
        }
      },
      connect: link.connect,
    })
    await started.promise
    controller.abort()
    await sleep(25)
    assert.equal(link.closes, 1, 'the phone is off at once')
    assert.equal(closed, false)
    if (drained) pending.resolve({ spawnId: 'delayed' })
    else pending.reject(Error('connection lost'))
    assert.deepEqual(await worker.close(), drained ? [{ terminalId: 'p', spawnId: 'delayed' }] : null)
    assert.ok(closed)
  })
}
