import { expect, it, vi } from 'vitest'
import { getRemoteInput, readScreenText } from '@/lib/terminal-registry'
import { nativeRetry } from './pool-runtime-binding'

vi.mock('@/lib/terminal-registry', () => ({ getRemoteInput: vi.fn(), readScreenText: vi.fn() }))
vi.mock('@/store/account-pool-store', () => ({}))
vi.mock('@/store/agent-accounts-store', () => ({}))

it('uses the verified Claude scheduled retry even when the text snapshot has lost physical wraps', () => {
  const field = { input: 'message' as const, composer: { empty: true, text: '' }, context: '', steps: 0, cols: 44 }
  vi.mocked(getRemoteInput).mockReturnValue({ ...field, retry: true })
  expect(nativeRetry('pane')).toBe(true)
  expect(readScreenText).not.toHaveBeenCalled()
  vi.mocked(getRemoteInput).mockReturnValue({ ...field, retry: true, menu: true })
  expect(nativeRetry('pane')).toBe(false)
  // A draft prevents a fresh switch, but an existing timer must still
  // suppress an automatic Continue from the pool.
  vi.mocked(readScreenText).mockReturnValue('────\n⚠ Usage limit reached · limit resets 1am\nContinuing automatically at 1am · esc to cancel')
  vi.mocked(getRemoteInput).mockReturnValue({ ...field, composer: { empty: false, text: 'draft' } })
  expect(nativeRetry('pane')).toBe(true)
  vi.mocked(getRemoteInput).mockReturnValue(undefined)
  expect(nativeRetry('pane')).toBe(false)
})
