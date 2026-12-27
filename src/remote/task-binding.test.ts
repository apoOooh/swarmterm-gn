import { it, expect, vi } from 'vitest'
vi.mock('@/store/app-store', () => ({}))
vi.mock('@/lib/terminal-registry', () => ({}))
import { bindingTimeline } from './task-binding'
it('binds delayed observations to the launch session only', () => {
  const t = bindingTimeline()
  const pair = ['pane', 'spawn'] as const
  const tick = (n: number, s: string) => t.observe(new Map([[JSON.stringify(pair), s]]), n, n)
  tick(100, 'first')
  tick(250, 'first')
  tick(310, 'second')
  tick(400, 'second')
  expect(t.lookup(pair, 200)).toBe('first')
  expect(t.lookup(pair, 350)).toBe('second')
  expect(t.lookup(pair, 350, 200)).toBeUndefined()
  expect(t.lookup(pair, 350, 320)).toBe('second')
  expect(t.lookup(pair, 350, 380)).toBeUndefined()
  for (const time of [99, 100, 260, 310, 400, 410]) expect(t.lookup(pair, time)).toBeUndefined()
  expect(t.lookup(['pane', 'replaced'], 200)).toBeUndefined()
  tick(4500, 'second')
  expect(t.lookup(pair, 3000)).toBeUndefined()
  t.observe(new Map(), 300, 4600)
  expect(t.lookup(pair, 200)).toBeUndefined()
})
