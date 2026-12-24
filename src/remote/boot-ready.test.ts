import { afterEach, expect, test, vi } from 'vitest'
import { STALL_MS, waitForStartup } from './boot-ready'

afterEach(() => { vi.useRealTimers() })

function fixture(worker = true) {
  vi.useFakeTimers()
  const saved = { writable: true, autostarting: false, opening: [] as string[] }
  const link = { status: 'Connecting…' }
  const generation = vi.fn(() => 'original')
  const acknowledge = vi.fn(async () => {})
  const waiting = vi.fn(async (): Promise<[string, string][]> => [['terminal', 'original']])
  const stalled = vi.fn()
  const mount = () => waitForStartup({ expected: worker ? [['terminal', 'original']] : null,
    workspace: () => saved, remote: () => link, generation, waiting, acknowledge, stalled })
  return { saved, link, generation, waiting, acknowledge, stalled, mount }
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

test('a session that ended before its pane was attached holds nothing up', async () => {
  const { generation, waiting, mount, acknowledge, stalled } = fixture()
  generation.mockReturnValue('replacement')
  waiting.mockRejectedValueOnce(new Error('host unreachable')).mockResolvedValue([['other', 'x']])
  mount()
  await vi.advanceTimersByTimeAsync(400)
  expect(waiting).toHaveBeenCalledTimes(1)
  expect(acknowledge).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1000)
  expect(waiting).toHaveBeenCalledTimes(2)
  expect(acknowledge).toHaveBeenCalledTimes(1)
  expect(stalled).not.toHaveBeenCalled()
})

test('a pane that is still starting is waited for, without asking the hosts', async () => {
  const { generation, waiting, mount, acknowledge } = fixture()
  generation.mockReturnValue(undefined as unknown as string)
  mount()
  await vi.advanceTimersByTimeAsync(5000)
  expect(waiting).not.toHaveBeenCalled()
  expect(acknowledge).not.toHaveBeenCalled()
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
  // At most the longest pause between two attempts.
  await vi.advanceTimersByTimeAsync(10_500)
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
