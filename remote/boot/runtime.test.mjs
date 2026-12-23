import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'

const bundle = await build({ entryPoints: [fileURLToPath(new URL('./runtime.mjs', import.meta.url))],
  platform: 'node', bundle: true, format: 'cjs', write: false })
const out = {}
new Function('module', 'require', bundle.outputFiles[0].text)(out, createRequire(import.meta.url))
const { startWorker } = out.exports
const panes = [{ terminalId: 'p', agentId: 'codex', cols: 80, rows: 24 }]
const fail = () => assert.fail('Unexpected stop')
async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await sleep(10)
  }
  assert.fail('Worker did not recover')
}

test('boot runtime retries missing launches past three attempts and recovers after exit', async t => {
  let events, attempts = 0, current, closes = 0
  const states = []
  const worker = await startWorker({ panes }, s => states.push(s), fail, undefined, {
    interval: 5,
    async open(options) {
      events = options
      return {
        async ensure() {
          if (++attempts < 5) throw Error('Folder unavailable')
          return { spawnId: String(attempts) }
        },
        close() {}, drained: () => true,
      }
    },
    connect(api) {
      current = api
      queueMicrotask(() => api.onStatus('online'))
      return { close() { closes++ } }
    },
  })
  t.after(() => worker.close())
  assert.deepEqual(states, ['waiting'])
  await until(() => states.at(-1) === 'online')
  const generation = () => current.watch({}, () => true)[0].workspaces[0].panes[0].generation
  const first = generation()
  events.onExit('p', '5')
  assert.equal(closes, 1)
  assert.equal(states.at(-1), 'waiting')
  await until(() => states.at(-1) === 'online')
  assert.notEqual(generation(), first)
  assert.deepEqual(await worker.close(), [{ terminalId: 'p', spawnId: '6' }])
})

for (const drained of [true, false]) {
  test('boot runtime drains a delayed create on shutdown, verified=' + drained, async () => {
    const controller = new AbortController()
    const pending = Promise.withResolvers()
    const started = Promise.withResolvers()
    let closed = false
    const startup = startWorker({ panes }, fail, fail, controller.signal, {
      async open() {
        return {
          ensure() { started.resolve(); return pending.promise },
          close() { closed = true }, drained: () => drained,
        }
      },
      connect: fail,
    })
    await started.promise
    controller.abort()
    await sleep(25)
    assert.equal(closed, false)
    if (drained) pending.resolve({ spawnId: 'delayed' })
    else pending.reject(Error('connection lost'))
    const worker = await startup
    assert.deepEqual(await worker.close(), drained ? [{ terminalId: 'p', spawnId: 'delayed' }] : null)
    assert.ok(closed)
  })
}
