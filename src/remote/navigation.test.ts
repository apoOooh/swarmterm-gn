import { expect, test } from 'vitest'
import { Trail } from '../../remote/web/navigation'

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
