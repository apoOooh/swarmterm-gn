import { afterEach, beforeEach, expect, test, vi } from 'vitest'
vi.mock('./desktop', () => ({ notifyPhone: vi.fn() }))
import { useAgentStateStore } from '@/store/agent-state-store'
import { WAITING_MS, watchWaiting } from './waiting'
import type { AgentEngineState } from '@/lib/agent-state/types'

const notify = vi.fn()
let stop = () => {}
const publish = (id: string, state: AgentEngineState, paneWatched = false) =>
  useAgentStateStore.getState().publish(id, state, { paneWatched, nowMs: Date.now() })
beforeEach(() => {
  vi.useFakeTimers()
  notify.mockClear()
  useAgentStateStore.setState({ byId: {} })
  stop = watchWaiting(notify)
})
afterEach(() => {
  stop()
  vi.useRealTimers()
})

test('one wait notifies once, also in the pane left focused on the PC', () => {
  publish('a', 'blocked', true)
  vi.advanceTimersByTime(WAITING_MS - 1)
  expect(notify).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  publish('a', 'blocked')
  publish('b', 'working')
  vi.advanceTimersByTime(WAITING_MS * 100)
  expect(notify).toHaveBeenCalledOnce()
  publish('a', 'working')
  publish('a', 'blocked')
  vi.advanceTimersByTime(WAITING_MS)
  expect(notify).toHaveBeenCalledTimes(2)
})

test('an answered question, a closed pane and a stopped watch stay silent', () => {
  publish('a', 'blocked')
  publish('b', 'blocked')
  vi.advanceTimersByTime(WAITING_MS - 1)
  publish('a', 'working')
  useAgentStateStore.getState().clear('b')
  vi.advanceTimersByTime(WAITING_MS)
  publish('c', 'blocked')
  stop()
  vi.advanceTimersByTime(WAITING_MS)
  expect(notify).not.toHaveBeenCalled()
})
