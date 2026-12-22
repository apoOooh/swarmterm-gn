import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createLanes, RUN_LIMIT_MS, SCAN_LIMIT_MS, WAIT_LIMIT_MS } from './lanes'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

function start(lanes: ReturnType<typeof createLanes>, op: string) {
  const settled = vi.fn()
  let permitted: (() => boolean) | undefined
  let end = (_value: string) => {}
  lanes.run<string>(op, (allowed) => {
    permitted = allowed
    return new Promise((resolve) => { end = resolve })
  }, (outcome) => settled(outcome))
  return { settled, started: () => !!permitted, permitted: () => permitted!(), end: (value: string) => end(value) }
}

test.each(['prompt.send', 'thread.get'])('%s keeps its permission after a normal end', async (op) => {
  const lanes = createLanes()
  const job = start(lanes, op)
  expect(job.permitted()).toBe(true)
  job.end('done')
  await vi.advanceTimersByTimeAsync(0)
  expect(job.settled).toHaveBeenCalledExactlyOnceWith({ value: 'done' })
  await vi.advanceTimersByTimeAsync(RUN_LIMIT_MS * 2)
  expect(job.permitted()).toBe(true)
  expect(job.settled).toHaveBeenCalledOnce()
})

test('a timeout revokes the permission and frees the lane', async () => {
  const lanes = createLanes()
  const job = start(lanes, 'prompt.send')
  await vi.advanceTimersByTimeAsync(RUN_LIMIT_MS)
  expect(job.permitted()).toBe(false)
  expect(job.settled).toHaveBeenCalledExactlyOnceWith({ refused: 'timeout' })
  expect(start(lanes, 'prompt.send').started()).toBe(true)
  job.end('late')
  await vi.advanceTimersByTimeAsync(0)
  expect(job.settled).toHaveBeenCalledOnce()
  expect(job.permitted()).toBe(false)
})

test('a leaving phone revokes what runs, drops what waits and answers neither', async () => {
  const lanes = createLanes()
  const read = start(lanes, 'thread.get')
  const write = start(lanes, 'prompt.send')
  const waiting = start(lanes, 'prompt.send')
  lanes.reset()
  expect(read.permitted()).toBe(false)
  const next = start(lanes, 'prompt.send')
  expect(next.started()).toBe(false)
  await vi.advanceTimersByTimeAsync(3000)
  expect(write.permitted()).toBe(false)
  expect(next.started()).toBe(true)
  await vi.advanceTimersByTimeAsync(WAIT_LIMIT_MS)
  expect(waiting.started()).toBe(false)
  for (const job of [read, write, waiting]) expect(job.settled).not.toHaveBeenCalled()
})

test.each(['draft.send', 'draft.clear', 'menu.key', 'agent.interrupt'])('%s never runs beside a message', async (op) => {
  const lanes = createLanes()
  const message = start(lanes, 'prompt.send')
  const other = start(lanes, op)
  expect(other.started()).toBe(false)
  message.end('done')
  await vi.advanceTimersByTimeAsync(0)
  expect(other.started()).toBe(true)
})

test('a waiting request is refused on time and never started later', async () => {
  const lanes = createLanes()
  const first = start(lanes, 'thread.get')
  const second = start(lanes, 'tool.get')
  await vi.advanceTimersByTimeAsync(WAIT_LIMIT_MS)
  expect(second.settled).toHaveBeenCalledExactlyOnceWith({ refused: 'busy' })
  first.end('done')
  await vi.advanceTimersByTimeAsync(0)
  expect(second.started()).toBe(false)
  expect(lanes.active().waiting).toBe(0)
})

test('a recent-session scan has its own time and does not hold up history', async () => {
  const lanes = createLanes()
  const scan = start(lanes, 'session.list')
  expect(start(lanes, 'thread.get').started()).toBe(true)
  await vi.advanceTimersByTimeAsync(SCAN_LIMIT_MS - 1)
  expect(scan.permitted()).toBe(true)
  await vi.advanceTimersByTimeAsync(1)
  expect(scan.settled).toHaveBeenCalledExactlyOnceWith({ refused: 'timeout' })
})
