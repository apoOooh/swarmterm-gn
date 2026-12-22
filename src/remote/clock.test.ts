import { afterEach, beforeEach, expect, test, vi } from 'vitest'

class FakeWorker {
  static all: FakeWorker[] = []
  onmessage = (_e: { data: number }) => {}
  asked: [number, number][] = []
  constructor() {
    FakeWorker.all.push(this)
  }
  postMessage(message: [number, number]) {
    this.asked.push(message)
  }
}

beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers()
  FakeWorker.all = []
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('the worker wakes a throttled page, and each timer runs once', async () => {
  vi.stubGlobal('Worker', FakeWorker)
  const { later } = await import('./clock')
  const first = vi.fn(), second = vi.fn(), cancelled = vi.fn()
  later(first, 1000)
  later(second, 2000)
  later(cancelled, 1000)()
  const [worker] = FakeWorker.all
  expect(FakeWorker.all).toHaveLength(1)
  expect(worker.asked.map(([, ms]) => ms)).toEqual([1000, 2000, 1000])
  for (const [id] of worker.asked) if (id !== worker.asked[1][0]) worker.onmessage({ data: id })
  expect(first).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(5000)
  expect(first).toHaveBeenCalledOnce()
  expect(second).toHaveBeenCalledOnce()
  expect(cancelled).not.toHaveBeenCalled()
})

test('without a worker the page timer remains', async () => {
  vi.stubGlobal('Worker', class { constructor() { throw Error('blocked') } })
  const { later } = await import('./clock')
  const run = vi.fn()
  later(run, 1000)
  await vi.advanceTimersByTimeAsync(1000)
  expect(run).toHaveBeenCalledOnce()
})
