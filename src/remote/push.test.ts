import { afterEach, expect, test, vi } from 'vitest'
import { watchNotices } from '../../remote/web/push'
import type { Kind } from '../../remote/web/push-subscription'
import { random } from './channel'
import { MAX_NOTICE_CHECK, type Request, type Response } from './protocol'

afterEach(() => vi.unstubAllGlobals())

const pc = random()
function displayed(kind: Kind = 'waiting', owner = pc, wait = random()) {
  return { data: { pc: owner, wait }, tag: kind + ':' + owner + ':' + wait, close: vi.fn() }
}

function browser() {
  const serviceWorker = Object.assign(new EventTarget(), {
    getRegistration: vi.fn(async (path: string) => ({
      scope: new URL(path, location.href).href,
      getNotifications: async () => list[path.split('/')[2] as Kind],
    })),
  })
  const list: Record<Kind, unknown[]> = { admin: [], waiting: [], account: [] }
  const page = new EventTarget()
  vi.stubGlobal('navigator', { serviceWorker })
  vi.stubGlobal('location', { href: 'https://remote.test/' })
  vi.stubGlobal('Notification', { permission: 'granted' })
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
  vi.stubGlobal('window', page)
  let live = true
  const request = vi.fn(async ({ checks }: Omit<Request, 'id'>): Promise<Response> => ({ id: 'check', settled: checks }))
  const monitor = watchNotices(pc, { request }, () => live)
  return { list, serviceWorker, request, monitor, page, disconnect: () => { live = false } }
}

test('only explicit answers for this PC, kind and question close a displayed notification', async () => {
  const { list, request, monitor } = browser()
  const old = displayed(), next = displayed(), unknown = displayed(), other = displayed('waiting', random())
  const legacy = { tag: random(), data: { pc, notice: random() }, close: vi.fn() }
  const wrongTag = displayed()
  wrongTag.tag = old.tag
  list.waiting = [old, next, other, legacy, unknown, wrongTag, null]
  request.mockResolvedValueOnce({ id: 'check', settled: { pc, kind: 'waiting', waits: [old.data.wait] } })
  await monitor.check()
  expect(request).toHaveBeenCalledExactlyOnceWith({ op: 'notices.check', checks: {
    pc, kind: 'waiting', waits: [old.data.wait, next.data.wait, unknown.data.wait],
  } })
  expect(old.close).toHaveBeenCalledOnce()
  for (const n of [next, other, legacy, unknown, wrongTag]) expect(n.close).not.toHaveBeenCalled()
  monitor.stop()
})

test('malformed, incomplete and mismatched responses cannot authorize any closure', async () => {
  const { list, request, monitor } = browser()
  const n = displayed('admin')
  list.admin = [n]
  const checks = { pc, kind: 'admin' as const, waits: [n.data.wait] }
  for (const fields of [
    {}, { settled: checks, error: 'Offline' }, { settled: { ...checks, pc: random() } },
    { settled: { ...checks, kind: 'waiting' as const } }, { settled: { ...checks, waits: [n.data.wait, random()] } },
  ]) {
    request.mockResolvedValueOnce({ id: 'check', ...fields })
    await monitor.check()
  }
  request.mockRejectedValueOnce(Error('lost connection'))
  await monitor.check()
  expect(n.close).not.toHaveBeenCalled()
  monitor.stop()
})

test('a late reply cannot close a new alert or affect a replacement connection', async () => {
  const { list, request, monitor, disconnect } = browser()
  const old = displayed(), next = displayed()
  list.waiting = [old]
  request.mockImplementationOnce(async ({ checks }) => {
    list.waiting = [next]
    return { id: 'check', settled: checks }
  })
  await monitor.check()
  expect(next.close).not.toHaveBeenCalled()
  request.mockImplementationOnce(async ({ checks }) => {
    disconnect()
    return { id: 'check', settled: checks }
  })
  await monitor.check()
  expect(next.close).not.toHaveBeenCalled()
  monitor.stop()
})

test('worker signals and browser wake trigger checks and stopping detaches the listeners', async () => {
  const { list, serviceWorker, request, monitor, page } = browser()
  const first = displayed('admin')
  list.admin = [first]
  const push = (id: string) => serviceWorker.dispatchEvent(new MessageEvent('message', { data: { checkWaits: id } }))
  push(random())
  expect(serviceWorker.getRegistration).not.toHaveBeenCalled()
  push(pc)
  await vi.waitFor(() => expect(first.close).toHaveBeenCalledOnce())
  list.admin = []
  const next = displayed()
  list.waiting = [next]
  page.dispatchEvent(new Event('pageshow'))
  await vi.waitFor(() => expect(next.close).toHaveBeenCalledOnce())
  monitor.stop()
  push(pc)
  document.dispatchEvent(new Event('visibilitychange'))
  await monitor.check()
  expect(request).toHaveBeenCalledTimes(2)
})

test('a browser denying access to service workers can still connect without cleanup', async () => {
  const { monitor, request } = browser()
  monitor.stop()
  vi.stubGlobal('navigator', { get serviceWorker() { throw Error('disabled') } })
  const disabled = watchNotices(pc, { request }, () => true)
  await disabled.check()
  disabled.stop()
  expect(request).not.toHaveBeenCalled()
})

test('scope mismatches and unsupported browsers are ignored, and large lists use bounded requests', async () => {
  const { list, serviceWorker, request, monitor } = browser()
  list.waiting = Array.from({ length: MAX_NOTICE_CHECK + 1 }, () => displayed())
  const get = serviceWorker.getRegistration.getMockImplementation()!
  serviceWorker.getRegistration.mockImplementation(async path => ({ ...await get(path), scope: location.href }))
  await monitor.check()
  expect(request).not.toHaveBeenCalled()
  serviceWorker.getRegistration.mockImplementation(get)
  await monitor.check()
  expect(request.mock.calls.map(([q]) => q.checks!.waits.length)).toEqual([MAX_NOTICE_CHECK, 1])
  serviceWorker.getRegistration.mockRejectedValue(Error('unsupported'))
  await monitor.check()
  monitor.stop()
})
