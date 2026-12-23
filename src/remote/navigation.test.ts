import { expect, test } from 'vitest'
import type { Workspace } from './protocol'
import { pruneReadings, readingKey, Trail } from '../../remote/web/navigation'

test('browser entries carry no PC, pane or media identifiers and a new view cuts forward history', () => {
  const states: unknown[] = []
  const moves: number[] = []
  const write = (value: unknown) => states.push(value)
  const trail = new Trail({ replaceState: write, pushState: write, go: delta => moves.push(delta!) })
  const chat = { pc: 'private', target: 'private pane' }
  trail.visit({})
  trail.visit(chat)
  trail.visit({ ...chat, media: 'private photo' })
  expect(JSON.stringify(states)).not.toContain('private')
  expect(trail.restore(states[0], () => true)).toBe(false)
  expect(moves).toEqual([2])
  expect(trail.restore(states[1], () => false)).toBe(true)
  expect(trail.current).toEqual(chat)
  trail.visit({ ...chat, live: true })
  expect(trail.restore(states[2], () => false)).toBe(false)
  expect(trail.back()).toBe(true)
  expect(moves).toEqual([2, -1])
  expect(trail.restore(null, () => false)).toBe(false)
})

test('reading positions expire with the pane generation, saved snapshot or history permission', () => {
  const live: Workspace = { id: 'w', saved: false, name: 'project', panes: [
    { id: 'p', agent: 'codex', name: 'pane', history: true, status: 'idle', generation: 'g1' },
  ] }
  const saved = { ...live, generation: 'snapshot', saved: true }
  const key = readingKey(live, live.panes[0])!
  const copy = readingKey(saved, live.panes[0])!
  expect(copy).not.toEqual(key)
  const chats = new Map([[key, 1], [copy, 2]])
  expect(pruneReadings([live, saved], chats, key)).toBe(true)
  expect(chats.size).toBe(2)
  live.panes[0].generation = 'g2'
  expect(pruneReadings([live, saved], chats, key)).toBe(false)
  expect([...chats.keys()]).toEqual([copy])
  saved.generation = 'changed'
  pruneReadings([live, saved], chats)
  expect(chats.size).toBe(0)
  chats.set(readingKey(live, live.panes[0])!, 3)
  live.panes[0].history = false
  pruneReadings([live], chats)
  expect(chats.size).toBe(0)
  delete live.panes[0].generation
  expect(readingKey(live, live.panes[0])).toBeUndefined()
})
