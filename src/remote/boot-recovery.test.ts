import { afterEach, expect, test, vi } from 'vitest'
import { hostFailures } from './boot-failure'
import { showProgress, showRecovery } from './boot-recovery'

type El = { tag: string; textContent: string; disabled?: boolean; children: El[]; onclick?: () => Promise<void> }
function fakePage() {
  const make = (tag: string) => {
    const el = { tag, textContent: '', style: {}, children: [] as El[], setAttribute: vi.fn(), focus: vi.fn(),
      appendChild: (child: El) => { el.children.push(child) }, remove: () => { body.children.length = 0 } }
    return el
  }
  const body = make('body')
  vi.stubGlobal('document', { createElement: make, body })
  const card = () => body.children[0].children[0]
  return { body, buttons: () => card().children.filter(e => e.tag === 'button'), text: () => card().children.map(e => e.textContent).join('\n') }
}
afterEach(() => { vi.unstubAllGlobals() })

test.each([
  ['lease', ['Try again', 'Close']],
  ...(['worker', ...Object.keys(hostFailures) as (keyof typeof hostFailures)[], 'list', 'storage', 'missing', 'generation', 'workspace', 'owner', 'unexpected'] as const)
    .map(reason => [reason, ['Try again', 'Start anyway', 'Close']] as const),
  ['stalled', ['Start anyway', 'Close']],
] as const)('%s names its code and offers only what can work', (reason, labels) => {
  const page = fakePage()
  const hide = showRecovery(reason, async () => {})
  expect(page.buttons().map(b => b.textContent)).toEqual(labels)
  expect(page.text()).toContain('Code: ' + reason)
  // Unknown failures can occur before the desktop acquires the lease and starts its timer.
  expect(page.text().includes('after about two minutes')).toBe(reason !== 'lease' && reason !== 'unexpected')
  expect(page.text().includes('closes sessions that cannot be reached')).toBe(reason !== 'lease')
  hide()
  expect(page.body.children).toEqual([])
})

test('waiting shows that sessions keep running and asks for nothing', () => {
  const page = fakePage()
  const hide = showProgress()
  expect(page.text()).toContain('They keep running')
  expect(page.buttons()).toEqual([])
  hide()
  expect(page.body.children).toEqual([])
})

test('one choice at a time, and a failed one can be repeated', async () => {
  const page = fakePage()
  let fail!: (error: Error) => void
  const choose = vi.fn(() => new Promise<void>((_, reject) => { fail = reject }))
  showRecovery('owner', choose)
  const click = page.buttons()[1].onclick!()
  expect(choose).toHaveBeenCalledWith('anyway')
  expect(page.buttons().every(b => b.disabled)).toBe(true)
  fail(new Error('C:\\private'))
  await click
  expect(page.buttons().some(b => b.disabled)).toBe(false)
  expect(page.text()).toContain('Start anyway failed')
  expect(page.text()).not.toContain('private')
})
