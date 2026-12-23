import { afterEach, expect, test, vi } from 'vitest'
import { waitForStartup } from './boot-ready'

afterEach(() => { vi.useRealTimers() })

function fixture(worker = true) {
  vi.useFakeTimers()
  const saved = { writable: true, autostarting: false, opening: [] as string[] }
  const link = { enabled: true, paired: true, paused: false, status: 'Connecting…' }
  const generation = vi.fn(() => 'original')
  const ack = vi.fn(async () => {})
  const mount = () => waitForStartup(worker ? [['terminal', 'original']] : null,
    () => saved, () => link, generation, ack)
  return { saved, link, generation, ack, mount }
}

test('failed or unmounted renderer cannot acknowledge a pre-login takeover', () => {
  const { mount, ack } = fixture()
  vi.advanceTimersByTime(110000)
  expect(ack).not.toHaveBeenCalled()
  const dispose = mount()
  dispose()
  vi.advanceTimersByTime(110000)
  expect(ack).not.toHaveBeenCalled()
})

test('handoff requires hydrated startup workspaces and every original spawn', () => {
  const { saved, generation, mount, ack } = fixture()
  saved.writable = false
  mount()
  vi.advanceTimersByTime(200)
  saved.writable = true
  saved.autostarting = true
  vi.advanceTimersByTime(200)
  saved.autostarting = false
  saved.opening.push('workspace')
  vi.advanceTimersByTime(200)
  saved.opening.pop()
  generation.mockReturnValue('replacement')
  vi.advanceTimersByTime(200)
  expect(ack).not.toHaveBeenCalled()
  generation.mockReturnValue('original')
  vi.advanceTimersByTime(500)
  expect(ack).toHaveBeenCalledTimes(1)
})

test.each(['Off', 'Credentials unavailable · retrying', 'Blocked by administrator',
  'Unavailable or blocked by administrator'])('no acknowledgement while Remote reports %s', status => {
  const { link, mount, ack } = fixture()
  link.status = status
  mount()
  vi.advanceTimersByTime(1000)
  expect(ack).not.toHaveBeenCalled()
  link.status = 'Online'
  link.paired = false
  vi.advanceTimersByTime(500)
  expect(ack).not.toHaveBeenCalled()
  link.paired = true
  link.status = 'Offline · retrying'
  vi.advanceTimersByTime(500)
  expect(ack).toHaveBeenCalledTimes(1)
})

test('desktop startup without a worker permits unpaired local use', () => {
  const { link, mount, ack, saved } = fixture(false)
  saved.autostarting = true
  saved.opening.push('stalled')
  link.enabled = false
  link.status = 'Off'
  mount()
  vi.advanceTimersByTime(500)
  expect(ack).toHaveBeenCalledTimes(1)
})
