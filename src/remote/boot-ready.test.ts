import { afterEach, expect, test, vi } from 'vitest'
import { STALL_MS, waitForStartup } from './boot-ready'

afterEach(() => { vi.useRealTimers() })

function fixture(worker = true) {
  vi.useFakeTimers()
  const saved = { writable: true, autostarting: false, opening: [] as string[] }
  const link = { status: 'Connecting…' }
  const generation = vi.fn(() => 'original')
  const acknowledge = vi.fn(async () => {})
  const stalled = vi.fn()
  const mount = () => waitForStartup({ expected: worker ? [['terminal', 'original']] : null,
    workspace: () => saved, remote: () => link, generation, acknowledge, stalled })
  return { saved, link, generation, acknowledge, stalled, mount }
}

test('failed or unmounted renderer cannot acknowledge a pre-login takeover', async () => {
  const { mount, acknowledge, stalled } = fixture()
  const dispose = mount()
  dispose()
  await vi.advanceTimersByTimeAsync(110_000)
  expect(acknowledge).not.toHaveBeenCalled()
  expect(stalled).not.toHaveBeenCalled()
})

test('handoff requires hydrated startup workspaces and every original spawn', async () => {
  const { saved, generation, mount, acknowledge } = fixture()
  saved.writable = false
  mount()
  await vi.advanceTimersByTimeAsync(200)
  saved.writable = true
  saved.autostarting = true
  await vi.advanceTimersByTimeAsync(200)
  saved.autostarting = false
  saved.opening.push('workspace')
  await vi.advanceTimersByTimeAsync(200)
  saved.opening.pop()
  generation.mockReturnValue('replacement')
  await vi.advanceTimersByTimeAsync(200)
  expect(acknowledge).not.toHaveBeenCalled()
  generation.mockReturnValue('original')
  await vi.advanceTimersByTimeAsync(500)
  expect(acknowledge).toHaveBeenCalledTimes(1)
})

test.each(['Off', 'Credentials unavailable · retrying', 'Blocked by administrator', 'Paused until resumed or restarted',
  'Online'])('Remote reporting %s does not hold the desktop back', async status => {
  const { link, mount, acknowledge } = fixture()
  link.status = status
  mount()
  await vi.advanceTimersByTimeAsync(500)
  expect(acknowledge).toHaveBeenCalledTimes(1)
})

test('waits only briefly for Remote to read its credentials', async () => {
  const { link, mount, acknowledge } = fixture()
  link.status = 'Loading'
  mount()
  await vi.advanceTimersByTimeAsync(9000)
  expect(acknowledge).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1500)
  expect(acknowledge).toHaveBeenCalledTimes(1)
})

test('a failed acknowledgement is repeated with growing pauses, never in parallel', async () => {
  const { mount, acknowledge, stalled } = fixture()
  acknowledge.mockRejectedValueOnce(new Error('busy')).mockRejectedValueOnce(new Error('busy'))
  mount()
  await vi.advanceTimersByTimeAsync(400)
  expect(acknowledge).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(5000)
  expect(acknowledge).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(110_000)
  expect(acknowledge).toHaveBeenCalledTimes(3)
  expect(stalled).not.toHaveBeenCalled()
})

test('a takeover that cannot finish is reported once and can still succeed', async () => {
  const { generation, mount, acknowledge, stalled } = fixture()
  generation.mockReturnValue('replacement')
  mount()
  await vi.advanceTimersByTimeAsync(STALL_MS + 5000)
  expect(stalled).toHaveBeenCalledTimes(1)
  generation.mockReturnValue('original')
  await vi.advanceTimersByTimeAsync(500)
  expect(acknowledge).toHaveBeenCalledTimes(1)
})

test('desktop startup without a worker permits unpaired local use and never reports a stall', async () => {
  const { link, mount, acknowledge, saved, stalled } = fixture(false)
  saved.autostarting = true
  saved.opening.push('stalled')
  link.status = 'Loading'
  acknowledge.mockRejectedValue(new Error('busy'))
  mount()
  await vi.advanceTimersByTimeAsync(500)
  expect(acknowledge).toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(STALL_MS * 2)
  expect(stalled).not.toHaveBeenCalled()
})
