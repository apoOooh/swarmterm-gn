import test from 'node:test'
import assert from 'node:assert/strict'
import { agentElapsed, agentMetadata, sameEvent, sameMessage, sameRun, timeline, toggleRun } from '../web/activity.ts'

test('agent cards use the child clock, stop on a recorded end and never invent a duration', () => {
  const active = { state: 'running', startedAt: 1000, model: ' opus ', effort: 'low' }
  assert.equal(agentMetadata(active, 1000), 'opus · low · Running for 0s')
  assert.equal(agentMetadata(active, 125000), 'opus · low · Running for 2m 04s')
  assert.equal(agentElapsed(active, 3901000), '1h 05m')
  const done = { ...active, state: 'completed', endedAt: 43000 }
  for (const now of [42000, 125000, 9000000]) {
    assert.equal(agentMetadata(done, now), 'opus · low · Completed in 42s')
    assert.equal(agentMetadata({ ...done, state: 'failed' }, now), 'opus · low · Failed after 42s')
  }
  for (const state of ['idle', 'unknown', 'completed', 'failed']) {
    assert.equal(agentElapsed({ ...active, state }, 125000), undefined)
  }
  for (const startedAt of [undefined, -1, 150000, Infinity, NaN]) {
    assert.equal(agentMetadata({ ...active, startedAt }, 125000), 'opus · low · Running')
  }
  assert.equal(agentMetadata({ ...done, endedAt: 800 }, 125000), 'opus · low · Completed')
  assert.equal(agentMetadata({ state: 'unknown', effort: 'medium' }, 125000), 'medium')
  assert.equal(agentMetadata({ state: 'unknown' }, 125000), '')
})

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

test('activity skips unchanged messages and subagents of a new page but not a changed one', () => {
  const message = { key: '1', role: 'assistant', text: 'Hi', at: '2026-12-22' }
  assert.ok(sameMessage(message, structuredClone(message)))
  for (const change of [{ key: '2' }, { role: 'user' }, { text: 'Hi there' }, { at: undefined }])
    assert.ok(!sameMessage(message, { ...message, ...change }))
  const event = { kind: 'subagent', action: 'spawn', state: 'started', name: 'Review' }
  assert.ok(sameEvent(event, structuredClone(event)))
  for (const change of [{ action: 'update' }, { state: 'failed' }, { name: 'Other' }])
    assert.ok(!sameEvent(event, { ...event, ...change }))
})
