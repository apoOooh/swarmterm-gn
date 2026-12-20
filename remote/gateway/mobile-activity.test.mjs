import test from 'node:test'
import assert from 'node:assert/strict'
import { sameRun, timeline, toggleRun } from '../web/activity.ts'

test('activity skips unchanged expanded lists on a watch or another toggle but compares every displayed item', () => {
  const tool = (key, text) => ({ key, role: 'tool', text })
  const messages = [
    tool('first', '→ Read'), tool('second', '→ Edit'), tool('third', '← tool result'),
    { key: 'separator', role: 'user', text: 'Again' }, tool('last', '→ Read'),
  ]
  const open = new Map([['first', true]])
  const rows = (items, choices = open) => timeline([{ messages: items }], choices)[0].rows
  const [first, , last] = rows(messages)
  const watch = rows([...structuredClone(messages), tool('fresh', '→ Read')])
  assert.ok(sameRun(first, watch[0]))
  assert.ok(!sameRun(last, watch[2]))
  const toggle = rows(messages, toggleRun(open, last, true))
  assert.ok(sameRun(first, toggle[0]))
  assert.ok(!sameRun(last, toggle[2]))
  for (const change of [tool('new', '→ Edit'), tool('second', '→ Write'), tool('second', '← tool error')]) {
    const changed = rows([messages[0], change, ...messages.slice(2)])
    assert.ok(!sameRun(first, changed[0]))
  }
})
