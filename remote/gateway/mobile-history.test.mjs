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

test('mobile history tells a conversation without a transcript from an unreadable one', () => {
  const none = { messages: [], found: false, truncated: false }
  const read = (state, page) => history(state, { type: 'watch', page })
  const fresh = read(initialHistory, { ...none, absent: true })
  assert.ok(fresh.absent && !fresh.stale)
  // Older desktops send no reason.
  assert.ok(read(fresh, none).stale && !read(fresh, none).absent)
  const started = watch(fresh, ['first'])
  assert.ok(!started.absent)
  // Messages that were shown before are kept. The file is gone, not new.
  const lost = read(started, { ...none, absent: true })
  assert.ok(lost.stale && !lost.absent)
  assert.deepEqual(keys(lost), ['first'])
  assert.ok(!history(fresh, { type: 'suspend' }).absent)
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

test('mobile history follows only advancing sparse watch cursors and preserves skipped record notices', () => {
  const first = watch(initialHistory, ['a', 'b'])
  const blank = watch(first, [])
  assert.deepEqual(keys(blank), ['a', 'b'])
  assert.ok(!blank.stale)
  let state = watch(blank, [], 'scan-0')
  assert.equal(state.pending.before, 'scan-0')
  const skipped = { ...page([], 'scan-1'), truncated: true }
  state = history(state, { type: 'reply', read: state.pending, response: { id: 'read', page: skipped } })
  for (let i = 1; i < 8; i++) state = reply(state, [], 'scan-' + (i + 1))
  assert.equal(state.pending, undefined)
  assert.deepEqual(keys(state), ['a', 'b'])
  // A redundant DOM commit can pull WebKit back to the bottom between
  // a gesture and its scroll event.
  assert.equal(watch(state, [], 'scan-0'), state)
  assert.equal(state.pending, undefined)
  state = reply(earlier(state, 'scan-8'), ['b', 'c'])
  assert.deepEqual(keys(state), ['a', 'b', 'c'])
  assert.ok(state.sections[0].truncated)
  state = watch(state, [], 'scan-0')
  assert.equal(state.pending, undefined)
  state = watch(state, [], 'different')
  assert.equal(state.pending.before, 'different')
  state = reply(state, ['c', 'd'])
  assert.ok(state.sections[0].truncated)
  assert.deepEqual(keys(state), ['a', 'b', 'c', 'd'])
  const unrelated = watch(state, ['new'])
  assert.equal(unrelated.sections[0].truncated, false)
})

test('mobile history follows consecutive sparse windows without duplicating an open gap', () => {
  let state = watch(initialHistory, ['a', 'b'])
  state = watch(state, [], 'scan-1')
  const pending = state.pending
  const sections = state.sections
  state = watch(state, [], 'superseded')
  state = watch(state, [], 'scan-2')
  assert.equal(state.sections, sections)
  assert.equal(state.pending, pending)
  state = reply(state, ['b', 'c'])
  assert.deepEqual(keys(state), ['a', 'b', 'c'])
  assert.equal(state.pending.before, 'scan-2')
  state = reply(state, ['c', 'd'])
  assert.deepEqual(keys(state), ['a', 'b', 'c', 'd'])
  state = watch(state, [], 'scan-3')
  state = watch(state, ['b', 'c', 'd', 'e'], 'newer')
  assert.deepEqual(keys(state), ['a', 'b', 'c', 'd', 'e'])
  state = reply(state, ['b', 'c'])
  assert.deepEqual(keys(state), ['a', 'b', 'c', 'd', 'e'])
  assert.equal(state.pending, undefined)
  assert.equal(state.sections.length, 1)
})

test('mobile history joins a delayed sparse read to a disjoint live window', () => {
  let state = watch(watch(initialHistory, ['a']), [], 'scan')
  state = watch(state, [], 'queued')
  state = watch(state, ['d'], 'before-d')
  assert.equal(state.pending.before, 'scan')
  state = reply(state, ['a', 'b'])
  assert.deepEqual(keys(state), ['a', 'b', 'd'])
  assert.equal(state.pending.before, 'before-d')
  state = reply(state, ['b', 'c'])
  assert.deepEqual(keys(state), ['a', 'b', 'c', 'd'])
  assert.equal(state.pending, undefined)
})

for (const failure of ['failed', 'budget-limited']) {
  test('mobile history bridges a ' + failure + ' sparse scan while backfilling a later window', () => {
    let state = watch(initialHistory, ['a', 'b'], 'before-a')
    state = history(state, { type: 'watch', page: { ...page([], 'scan'), truncated: true } })
    if (failure === 'failed') {
      state = history(state, { type: 'reply', read: state.pending, response: { id: 'a', error: 'temporary' } })
      assert.equal(state.error, 'temporary')
    } else {
      for (let i = 1; i <= 8; i++) state = reply(state, [], 'scan-' + i)
    }
    assert.equal(state.pending, undefined)
    state = watch(state, ['d'], 'before-d')
    assert.equal(state.pending.before, 'before-d')
    state = reply(state, ['b', 'c'], 'before-b')
    assert.deepEqual(keys(state), ['a', 'b', 'c', 'd'])
    assert.equal(state.sections.length, 1)
    assert.equal(state.sections[0].older, 'before-a')
    assert.ok(state.sections[0].truncated)
    assert.equal(state.pending, undefined)
    assert.equal(state.error, undefined)
  })
}

test('mobile history joins every overlapping section in one watch before the old read returns', () => {
  let state = watch(initialHistory, ['a', 'b'])
  state = watch(state, [], 'scan')
  state = watch(state, ['d', 'e'], 'before-d')
  state = watch(state, ['g'], 'before-g')
  state = watch(state, ['b', 'c', 'd', 'e', 'f', 'g', 'h'], 'before-b')
  assert.deepEqual(keys(state), [...'abcdefgh'])
  assert.equal(state.sections.length, 1)
  state = reply(state, ['a', 'b'])
  assert.equal(state.pending, undefined)
})

test('mobile history merges a delayed sparse page into the newer window on its right', () => {
  let state = watch(watch(initialHistory, ['a']), [], 'scan')
  state = watch(state, ['d', 'e'], 'before-d')
  state = reply(state, ['c', 'd'], 'before-c')
  assert.deepEqual(keys(state), ['a', 'c', 'd', 'e'])
  assert.equal(state.pending.before, 'before-c')
  state = reply(state, ['a', 'b'])
  assert.deepEqual(keys(state), [...'abcde'])
  assert.equal(state.pending, undefined)
})

test('mobile history accepts a pending gap read when a wider watch still leaves a gap', () => {
  let state = watch(watch(initialHistory, ['a']), ['d'], 'before-d')
  state = watch(state, ['c', 'd', 'e'], 'before-c')
  state = reply(state, ['a', 'b', 'c'])
  assert.deepEqual(keys(state), [...'abcde'])
  assert.equal(state.pending, undefined)
})

test('mobile history preserves the advanced empty cursor after the read limit and coalesces later watches', () => {
  let state = earlier(watch(initialHistory, [], 'start'))
  for (let i = 1; i <= 8; i++) state = reply(state, [], String(i))
  assert.equal(state.pending, undefined)
  state = watch(state, [], 'moving-1')
  state = watch(state, [], 'moving-2')
  assert.equal(state.pending, undefined)
  assert.equal(state.sections[0].older, '8')
  state = earlier(state)
  assert.equal(state.pending.before, '8')
  state = watch(state, [], 'moving-3')
  state = reply(state, ['first'])
  assert.deepEqual(keys(state), ['first'])
  assert.equal(state.pending.before, 'moving-3')
  state = reply(state, ['first', 'second'])
  assert.deepEqual(keys(state), ['first', 'second'])
  assert.equal(state.pending, undefined)
})

test('mobile history checks a newer sparse window when the old scan reaches an empty beginning', () => {
  let state = earlier(watch(initialHistory, [], 'start'))
  state = history(state, { type: 'watch', page: { ...page([], 'next'), truncated: true } })
  state = reply(state, [])
  assert.equal(state.sections.length, 1)
  assert.equal(state.pending.before, 'next')
  state = reply(state, ['first'])
  assert.deepEqual(keys(state), ['first'])
  assert.ok(state.sections[0].truncated)
  assert.equal(state.pending, undefined)
})

test('mobile history finishes a deferred gap within the same budget while sparse watches keep advancing', () => {
  let state = watch(watch(initialHistory, ['a']), [], '0')
  for (let i = 1; i <= 8; i++) {
    state = watch(state, [], 'moving-' + i)
    assert.equal(state.pending.before, String(i - 1))
    state = reply(state, [], String(i))
  }
  assert.equal(state.pending, undefined)
  state = watch(state, [], 'latest')
  assert.equal(state.pending, undefined)
  assert.equal(state.sections[1].older, '8')
  state = reply(earlier(state, '8'), ['a', 'b'])
  assert.deepEqual(keys(state), ['a', 'b'])
  assert.equal(state.pending.before, 'latest')
  assert.deepEqual(keys(reply(state, ['b', 'c'])), ['a', 'b', 'c'])
})

test('mobile history counts a deferred sparse window against the same eight reads', () => {
  let state = watch(watch(initialHistory, ['a']), [], '0')
  for (let i = 1; i < 8; i++) state = reply(state, [], String(i))
  state = watch(state, [], 'queued')
  state = reply(state, ['a', 'b'])
  assert.deepEqual(keys(state), ['a', 'b'])
  assert.equal(state.pending, undefined)
  assert.equal(state.sections[1].older, 'queued')
  assert.equal(watch(state, [], 'queued'), state)
  assert.deepEqual(keys(reply(earlier(state, 'queued'), ['b', 'c'])), ['a', 'b', 'c'])
})

test('mobile history suspends a read without reusing the pending connection or dropping earlier pages', () => {
  const active = earlier(watch(initialHistory, ['d'], 'before-d'))
  const loaded = reply(active, ['b', 'c'], 'before-b')
  const old = earlier(loaded)
  const offline = history(old, { type: 'suspend' })
  assert.equal(offline.pending, undefined)
  assert.deepEqual(keys(offline), ['b', 'c', 'd'])
  const restored = earlier(watch(offline, ['d', 'e'], 'before-d'))
  assert.equal(reply(restored, ['stale'], undefined, old.pending), restored)
  assert.deepEqual(keys(reply(restored, ['a'])), ['a', 'b', 'c', 'd', 'e'])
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
