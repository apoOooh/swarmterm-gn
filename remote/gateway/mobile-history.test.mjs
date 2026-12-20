import test from 'node:test'
import assert from 'node:assert/strict'
import { history, initialHistory } from '../web/history.ts'

function page(keys, older) {
  const messages = keys.map((key) => ({ key, text: key, role: 'assistant' }))
  return { messages, older, found: true, truncated: false }
}
const watch = (state, keys, older) => history(state, { type: 'watch', page: page(keys, older) })
const earlier = (state, before = state.sections[0].older) => history(state, { type: 'earlier', before })
const reply = (state, keys, older, read = state.pending) =>
  history(state, { type: 'reply', read, response: { id: 'read', page: page(keys, older) } })
const keys = (state) => state.sections.flatMap((s) => s.messages.map((m) => m.key))

test('mobile history ignores a superseded request even at the same cursor', () => {
  const old = earlier(watch(initialHistory, ['old'], 'cursor'))
  const view = earlier(watch(history(old, { type: 'reset' }), ['new'], 'cursor'))
  assert.equal(earlier(view), view)
  assert.equal(reply(view, ['stale'], undefined, old.pending), view)
  assert.deepEqual(keys(reply(view, ['first'])), ['first', 'new'])
})

test('mobile history bounds automatic sparse reads and allows another deliberate attempt', () => {
  let state = earlier(watch(initialHistory, [], '0'))
  for (let i = 1; i <= 8; i++) {
    assert.equal(state.pending.before, String(i - 1))
    state = reply(state, [], String(i))
  }
  assert.equal(state.pending, undefined)
  assert.equal(state.sections[0].older, '8')
  state = reply(earlier(state), [], '8')
  assert.equal(state.pending, undefined)
  assert.deepEqual(keys(reply(earlier(state), ['first'])), ['first'])
})

test('mobile history fills queued gaps in order while a prepend and overlapping updates arrive', () => {
  let state = earlier(watch(initialHistory, ['c', 'd'], 'c'))
  state = watch(state, ['g', 'h'], 'g')
  state = watch(state, ['k', 'l'], 'k')
  state = watch(state, ['l', 'm'], 'l')
  assert.equal(state.pending.before, 'c')
  state = reply(state, ['a', 'b', 'c'])
  assert.equal(state.pending.before, 'g')
  state = reply(state, ['e', 'f'], 'e')
  assert.equal(state.pending.before, 'e')
  state = reply(state, ['c', 'd'], 'c')
  assert.equal(state.pending.before, 'k')
  state = reply(state, ['h', 'i', 'j'], 'h')
  assert.equal(state.pending, undefined)
  assert.equal(state.sections.length, 1)
  assert.deepEqual(keys(state), [...'abcdefghijklm'])
  assert.equal(state.sections[0].older, undefined)
})

test('mobile history discards a replaced transcript when backfilling reaches the beginning without overlap', () => {
  const old = watch(initialHistory, ['old-a', 'old-b'], 'old-cursor')
  const next = watch(old, ['new-b'], 'new-cursor')
  assert.equal(next.pending.before, 'new-cursor')
  const joined = reply(next, ['new-a'])
  assert.deepEqual(keys(joined), ['new-a', 'new-b'])
  assert.equal(joined.sections[0].older, undefined)
  assert.deepEqual(keys(watch(old, ['fresh'])), ['fresh'])
})

test('mobile history takes the older cursor and order from a gap read that spans the previous short window', () => {
  const short = watch(initialHistory, ['c', 'd'], 'before-c')
  const gap = watch(short, ['g', 'h'], 'before-g')
  const joined = reply(gap, ['b', 'c', 'd', 'e', 'f'], 'before-b')
  assert.deepEqual(keys(joined), [...'bcdefgh'])
  assert.equal(joined.sections[0].older, 'before-b')
})

test('mobile history preserves the first sparse read during an incoming tail change', () => {
  const reading = earlier(watch(initialHistory, [], 'sparse'))
  const updated = watch(reading, ['last'], 'latest')
  const previous = reply(updated, ['first'])
  assert.deepEqual(keys(previous), ['first', 'last'])
  const finished = reply(previous, ['first', 'middle'])
  assert.deepEqual(keys(finished), ['first', 'middle', 'last'])
})

test('mobile history shares the automatic read limit across a burst of disjoint watches', () => {
  let state = watch(initialHistory, ['0'])
  for (let i = 1; i <= 10; i++) state = watch(state, [String(i)], 'before-' + i)
  for (let i = 0; i < 8; i++) {
    assert.equal(state.pending.before, 'before-' + (i + 1))
    state = reply(state, [String(i)])
  }
  assert.equal(state.pending, undefined)
  assert.equal(state.sections.length, 3)
  state = reply(earlier(state, 'before-9'), ['8'])
  state = reply(earlier(state, 'before-10'), ['9'])
  assert.equal(state.sections.length, 1)
  assert.deepEqual(keys(state), Array.from({ length: 11 }, (_, i) => String(i)))
})

test('mobile history retains a complete transcript beyond 1500 rows through sliding watches', () => {
  const all = Array.from({ length: 1801 }, (_, i) => String(i))
  let state = watch(initialHistory, all.slice(1740, 1800), '1740')
  for (let before = 1740; before > 0; before -= 60) {
    state = earlier(state)
    if (before === 300) state = watch(state, all.slice(1741), '1741')
    assert.equal(state.pending.before, String(before))
    state = reply(state, all.slice(before - 60, before), before === 60 ? undefined : String(before - 60))
  }
  assert.deepEqual(keys(state), all)
  assert.equal(state.sections[0].older, undefined)
})
