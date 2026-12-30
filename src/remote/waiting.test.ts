import { afterEach, beforeEach, expect, test, vi } from 'vitest'
vi.mock('./desktop', () => ({ notifyPhone: vi.fn(), settlePhone: vi.fn() }))
const terminal = vi.hoisted(() => ({ generation: 1, status: 'running', listeners: new Map<string, () => void>() }))
vi.mock('@/lib/terminal-registry', () => ({
  getTerminalGeneration: () => terminal.generation,
  getTerminalStatus: () => ({ kind: terminal.status }),
  subscribeTerminalStatus: (id: string, fn: () => void) => {
    terminal.listeners.set(id, fn)
    return () => terminal.listeners.delete(id)
  },
}))
import { agentQuestion, useAgentStateStore } from '@/store/agent-state-store'
import { WAITING_MS, watchWaiting } from './waiting'
import type { AgentEngineState } from '@/lib/agent-state/types'

const notify = vi.fn()
const settle = vi.fn()
let stop = () => {}
const publish = (id: string, state: AgentEngineState, paneWatched = false) =>
  useAgentStateStore.getState().publish(id, state, { paneWatched, nowMs: Date.now() })
beforeEach(() => {
  vi.useFakeTimers()
  notify.mockClear()
  settle.mockClear()
  terminal.status = 'running'
  terminal.generation = 1
  useAgentStateStore.setState({ byId: {} })
  stop = watchWaiting(notify, settle)
})
afterEach(() => {
  stop()
  expect(terminal.listeners.size).toBe(0)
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

test('a follow-up question during a continuous wait gets a new grace period', () => {
  publish('a', 'blocked')
  vi.advanceTimersByTime(WAITING_MS)
  agentQuestion('a')
  expect(settle.mock.calls).toEqual([['a']])
  vi.advanceTimersByTime(WAITING_MS - 1)
  expect(notify).toHaveBeenCalledOnce()
  vi.advanceTimersByTime(1)
  expect(notify.mock.calls).toEqual([['a'], ['a']])
  agentQuestion('a')
  publish('a', 'idle')
  vi.advanceTimersByTime(WAITING_MS)
  expect(notify).toHaveBeenCalledTimes(2)
})

test('a detector gap keeps the same notified wait until work resumes', () => {
  publish('a', 'blocked')
  vi.advanceTimersByTime(WAITING_MS)
  publish('a', 'unknown')
  vi.advanceTimersByTime(WAITING_MS)
  publish('a', 'blocked')
  vi.advanceTimersByTime(WAITING_MS)
  expect(notify).toHaveBeenCalledOnce()
  expect(settle).not.toHaveBeenCalled()
  publish('a', 'working')
  expect(settle).toHaveBeenCalledExactlyOnceWith('a')
})

test('a same-agent respawn settles the prior generation and can notify again without an exit event', () => {
  publish('a', 'blocked')
  vi.advanceTimersByTime(WAITING_MS)
  publish('a', 'unknown')
  terminal.status = 'connecting'
  terminal.listeners.get('a')!()
  expect(settle).not.toHaveBeenCalled()
  terminal.generation++
  terminal.status = 'running'
  terminal.listeners.get('a')!()
  expect(settle).toHaveBeenCalledExactlyOnceWith('a')
  publish('a', 'blocked')
  vi.advanceTimersByTime(WAITING_MS)
  expect(notify.mock.calls).toEqual([['a'], ['a']])
})

test('a delayed detector report cannot notify after the process has exited', () => {
  terminal.status = 'exited'
  publish('a', 'blocked')
  vi.advanceTimersByTime(WAITING_MS)
  expect(notify).not.toHaveBeenCalled()
})

test('exit while already unknown settles once without another detector update', () => {
  publish('a', 'blocked')
  vi.advanceTimersByTime(WAITING_MS)
  publish('a', 'unknown')
  terminal.status = 'exited'
  terminal.listeners.get('a')!()
  useAgentStateStore.getState().clear('a')
  expect(settle).toHaveBeenCalledExactlyOnceWith('a')
})

test('a detector gap before the grace period expires cannot send an unconfirmed wait', () => {
  publish('a', 'blocked')
  vi.advanceTimersByTime(WAITING_MS - 1)
  publish('a', 'unknown')
  vi.advanceTimersByTime(WAITING_MS)
  expect(notify).not.toHaveBeenCalled()
  publish('a', 'blocked')
  vi.advanceTimersByTime(WAITING_MS)
  expect(notify).toHaveBeenCalledExactlyOnceWith('a')
})

test('each waiting conversation settles independently', () => {
  publish('a', 'blocked')
  publish('b', 'blocked')
  publish('c', 'blocked')
  publish('c', 'working')
  vi.advanceTimersByTime(WAITING_MS)
  publish('a', 'working')
  expect(notify.mock.calls).toEqual([['a'], ['b']])
  expect(settle.mock.calls).toEqual([['a']])
  useAgentStateStore.getState().clear('b')
  expect(settle.mock.calls).toEqual([['a'], ['b']])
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
