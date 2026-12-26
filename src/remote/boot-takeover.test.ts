import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Startup } from './boot-ready'
import type { Choice } from './boot-recovery'

const mocks = vi.hoisted(() => ({
  takeOverDesktop: vi.fn(), acceptDesktop: vi.fn(), confirmQuit: vi.fn(), prepare: vi.fn(),
  commit: vi.fn(), allowPhone: vi.fn(), release: vi.fn(), hide: vi.fn(), hideProgress: vi.fn(), showProgress: vi.fn(), cancel: vi.fn(),
  dialogs: [] as { reason: string; choose: (choice: Choice) => Promise<void> }[],
  startup: undefined as Startup | undefined,
}))
vi.mock('@/tauri/remote-boot', () => ({ takeOverDesktop: mocks.takeOverDesktop, acceptDesktop: mocks.acceptDesktop }))
vi.mock('@/tauri/app', () => ({ confirmQuit: mocks.confirmQuit }))
vi.mock('@/tauri/window', () => ({ showWindow: async () => {} }))
vi.mock('@/lib/terminal-registry', () => ({
  getTerminalStatus: (id: string) => ({ kind: ({ ended: 'exited', new: 'connecting' } as Record<string, string>)[id] ?? 'running' }), getTerminalSpawnId: () => 'spawn',
}))
vi.mock('@/store/saved-workspaces-store', () => ({
  prepareWorkspaceHandoff: mocks.prepare, useSavedWorkspacesStore: { getState: vi.fn() },
}))
vi.mock('./desktop', () => ({ deferPhoneAccess: () => mocks.allowPhone, useRemote: { getState: vi.fn() } }))
vi.mock('./boot-snapshot', () => ({ deferBootWrites: () => mocks.release }))
vi.mock('./boot-ready', () => ({ waitForStartup: (startup: Startup) => { mocks.startup = startup; return mocks.cancel } }))
vi.mock('./boot-recovery', () => ({
  showProgress: () => { mocks.showProgress(); return mocks.hideProgress },
  showRecovery: (reason: string, choose: (choice: Choice) => Promise<void>) => {
    mocks.dialogs.push({ reason, choose })
    return mocks.hide
  },
}))
import { TakeoverError } from './boot-failure'
import { takeOver } from './boot-takeover'

const expected = [['p', 'spawn']]
const root = () => ({ inert: false }) as HTMLElement
beforeEach(() => {
  mocks.prepare.mockImplementation(async (panes: [string, string][]) => ({ expected: panes, commit: mocks.commit }))
  mocks.acceptDesktop.mockResolvedValue(undefined)
})
afterEach(() => {
  vi.resetAllMocks()
  mocks.dialogs.length = 0
  mocks.startup = undefined
})

test('phone access, saved workspaces and the window open only after native acceptance', async () => {
  mocks.takeOverDesktop.mockResolvedValue(expected)
  const el = root()
  const hydrated = await takeOver(el)
  expect(el.inert).toBe(true)
  hydrated!()
  expect(mocks.startup!.generation('p')).toBe('spawn')
  expect(mocks.startup!.generation('ended')).toBe('spawn')
  expect(mocks.startup!.generation('new')).toBeUndefined()
  expect(await mocks.startup!.waiting()).toEqual(expected)
  mocks.takeOverDesktop.mockResolvedValueOnce(null)
  expect(await mocks.startup!.waiting()).toEqual([])
  mocks.acceptDesktop.mockRejectedValueOnce(new Error('busy'))
  await expect(mocks.startup!.acknowledge()).rejects.toThrow()
  expect(mocks.allowPhone).not.toHaveBeenCalled()
  expect(el.inert).toBe(true)
  await mocks.startup!.acknowledge()
  for (const step of [mocks.allowPhone, mocks.commit, mocks.release]) expect(step).toHaveBeenCalledOnce()
  expect(el.inert).toBe(false)
})

test('only panes that open on start hold the desktop back', async () => {
  mocks.takeOverDesktop.mockResolvedValue([['p', 'spawn'], ['unpinned', 'spawn']])
  mocks.prepare.mockResolvedValue({ expected, commit: mocks.commit })
  ;(await takeOver(root()))!()
  expect(mocks.startup!.expected).toEqual(expected)
})

test('a slow handover says what is going on, a quick one shows nothing', async () => {
  vi.useFakeTimers()
  try {
    let finish!: (value: unknown) => void
    mocks.takeOverDesktop.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    for (const [ms, shown] of [[1000, 0], [2000, 1]]) {
      const mounted = takeOver(root())
      await vi.advanceTimersByTimeAsync(ms)
      expect(mocks.showProgress).toHaveBeenCalledTimes(shown)
      expect(mocks.hideProgress).not.toHaveBeenCalled()
      finish(expected)
      await mounted
      await vi.advanceTimersByTimeAsync(5000)
      expect(mocks.showProgress).toHaveBeenCalledTimes(shown)
      expect(mocks.hideProgress).toHaveBeenCalledTimes(shown)
    }
  } finally { vi.useRealTimers() }
})

test('an ordinary start is never inert and has nothing to prepare', async () => {
  mocks.takeOverDesktop.mockResolvedValue(null)
  const el = root()
  ;(await takeOver(el))!()
  expect(el.inert).toBe(false)
  expect(mocks.prepare).not.toHaveBeenCalled()
  await mocks.startup!.acknowledge()
  expect(mocks.acceptDesktop).toHaveBeenCalledOnce()
})

test('a busy lease can be retried without starting over', async () => {
  mocks.takeOverDesktop.mockRejectedValueOnce('Desktop lease unavailable').mockResolvedValueOnce(expected)
  const mounted = takeOver(root())
  await vi.waitFor(() => expect(mocks.dialogs).toHaveLength(1))
  expect(mocks.dialogs[0].reason).toBe('lease')
  await mocks.dialogs[0].choose('retry')
  expect(await mounted).toBeTypeOf('function')
  expect(mocks.hide).toHaveBeenCalledOnce()
})

test.each([
  ['Worker state unavailable', 'worker'],
  ['host-generation', 'host-generation'],
  ['host-list-timeout', 'host-list-timeout'],
  ['C:\\private went wrong', 'unexpected'],
])('"%s" is no workspace mismatch and is never retried or forced by itself', async (error, reason) => {
  vi.useFakeTimers()
  try {
    mocks.takeOverDesktop.mockRejectedValue(error)
    void takeOver(root())
    await vi.advanceTimersByTimeAsync(120_000)
    expect(mocks.dialogs.map(d => d.reason)).toEqual([reason])
    expect(mocks.takeOverDesktop).toHaveBeenCalledOnce()
    expect(mocks.prepare).not.toHaveBeenCalled()
    expect(mocks.acceptDesktop).not.toHaveBeenCalled()
  } finally { vi.useRealTimers() }
})

test('unverified sessions need a decision: force, or leave them to the worker', async () => {
  mocks.takeOverDesktop.mockResolvedValue(expected)
  mocks.prepare.mockRejectedValue(new TakeoverError('generation'))
  const el = root()
  const mounted = takeOver(el)
  await vi.waitFor(() => expect(mocks.dialogs).toHaveLength(1))
  expect(mocks.dialogs[0].reason).toBe('generation')
  await mocks.dialogs[0].choose('close')
  expect(mocks.confirmQuit).toHaveBeenCalledWith(true)
  expect(mocks.acceptDesktop).not.toHaveBeenCalled()
  mocks.acceptDesktop.mockRejectedValueOnce(new Error('busy'))
  await expect(mocks.dialogs[0].choose('anyway')).rejects.toThrow()
  expect(mocks.hide).not.toHaveBeenCalled()
  await mocks.dialogs[0].choose('anyway')
  expect(mocks.acceptDesktop).toHaveBeenLastCalledWith(true)
  expect(await mounted).toBeUndefined()
  expect(el.inert).toBe(false)
})

test('a stalled takeover can be forced, and a late success removes the dialog', async () => {
  mocks.takeOverDesktop.mockResolvedValue(expected)
  for (const late of [false, true]) {
    const el = root()
    ;(await takeOver(el))!()
    mocks.startup!.stalled()
    const { reason, choose } = mocks.dialogs.at(-1)!
    expect(reason).toBe('stalled')
    if (late) await mocks.startup!.acknowledge()
    else {
      await choose('anyway')
      expect(mocks.acceptDesktop).toHaveBeenLastCalledWith(true)
      expect(mocks.cancel).toHaveBeenCalled()
    }
    expect(el.inert).toBe(false)
  }
  expect(mocks.hide).toHaveBeenCalledTimes(2)
  expect(mocks.commit).toHaveBeenCalledTimes(2)
})
