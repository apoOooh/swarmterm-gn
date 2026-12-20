import test from 'node:test'
import assert from 'node:assert/strict'
import { history, initialHistory } from '../web/history.ts'

// Each seed describes an append-only chat. Vary window sizes and read
// latency, interleave sparse watches and errors, then page back to the start.
function run(seed) {
  let state = initialHistory, random = seed, cursor = 0, step = 0
  function rand(limit) {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0
    return Math.floor(random / 4294967296 * limit)
  }
  function range(end, limit) {
    const first = Math.max(1, end - limit + 1)
    const messages = Array.from({ length: end + 1 - first }, (_, i) => ({
      key: String(first + i), role: (first + i) % 3 ? 'assistant' : 'user', text: 'Identical text',
    }))
    return { found: true, truncated: false, messages, older: first > 1 ? String(first - 1) : undefined }
  }
  function gap(end, depth) {
    return { found: true, truncated: false, messages: [], older: [end, depth, ++cursor].join('/') }
  }
  function apply(action) {
    state = history(state, action)
    const where = `seed ${seed}, step ${++step}, ${action.type}`
    if (state.pending) assert.ok(state.pending.visited.length < 8, where)
    // A later page might repair an overlap. The intermediate render
    // must also have unique message keys and stay in chronological order.
    let last = 0
    for (const section of state.sections) {
      for (const { key } of section.messages) {
        if (Number(key) <= last) assert.fail(`${where}, row ${key} after ${last}`)
        last = Number(key)
      }
    }
  }
  let latest = 5 + rand(55)
  function live() {
    latest += rand(7) === 0 ? 65 + rand(45) : rand(9)
    const page = rand(5) === 0 ? gap(latest, 1 + rand(4)) : range(latest, 12 + rand(49))
    apply({ type: 'watch', page })
    if (rand(9) === 0) apply({ type: 'watch', page })
  }
  function earlier() {
    const choices = state.sections.map((s) => s.older).filter(Boolean)
    if (!choices.length || state.pending) return
    apply({ type: 'earlier', before: choices[rand(choices.length)] })
  }
  function reply(failure = false) {
    const read = state.pending
    if (!read) return
    const [end, depth = 0] = read.before.split('/').map(Number)
    const page = depth > 1 ? gap(end, depth - 1) : range(end, 12 + rand(49))
    apply({ type: 'reply', read, response: failure ? { id: 'a', error: 'temporary' } : { id: 'b', page } })
  }
  live()
  for (let n = 0; n < 27; n++) {
    if (rand(3) !== 0) earlier()
    if (rand(4) === 0) apply({ type: 'watch', page: { found: false, messages: [], truncated: false } })
    live()
    if (rand(4) === 0) live()
    if (rand(3) !== 0) reply(rand(12) === 0)
    if (rand(2)) reply()
  }
  apply({ type: 'watch', page: range(latest, 47) })
  for (let i = 0; i < 320; i++) {
    if (!state.pending) earlier()
    if (!state.pending) break
    reply()
  }
  assert.equal(state.pending, undefined, 'seed ' + seed)
  assert.equal(state.sections.length, 1, 'seed ' + seed)
  assert.deepEqual(state.sections[0].messages, range(latest, latest).messages, 'seed ' + seed)
}

test('mobile history keeps every intermediate render ordered during 240 deterministic paging sequences', () => {
  for (let seed = 1; seed <= 240; seed++) run(seed)
})
