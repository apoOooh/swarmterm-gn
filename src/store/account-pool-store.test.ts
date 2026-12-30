import { beforeEach, expect, it, vi } from 'vitest'
import { deleteAccountPool, getAccountStatus, listAccountPools, saveAccountPool, setAccountBlock, type AccountPool } from '@/tauri/accounts'
import { pickPoolStart, startPoolUsagePoll, useAccountPoolStore } from './account-pool-store'
import { useAgentAccountsStore } from './agent-accounts-store'
import { useAccountUsageStore } from './account-usage-store'

vi.mock('@/tauri/accounts', () => ({
  listAgentAccounts: vi.fn(), saveAgentAccount: vi.fn(), deleteAgentAccount: vi.fn(), getAccountStatus: vi.fn(), getDefaultAccountNames: vi.fn(async () => ({})),
  listAccountPools: vi.fn(), saveAccountPool: vi.fn(), deleteAccountPool: vi.fn(), setAccountBlock: vi.fn()
}))

const NOW = 1_800_000_000_000
const pool: AccountPool = { id: 'p', name: 'Work', provider: 'claude-code', members: ['a', null, 'b'], threshold: 90, whenExhausted: 'resume' }
const sample = (pct: number) => ({ fiveHour: { pct, resetsAt: NOW / 1000 + 3600 }, sevenDay: { pct: 5, resetsAt: NOW / 1000 + 86400 }, at: NOW })

beforeEach(() => {
  vi.resetAllMocks()
  useAccountPoolStore.setState({ pools: [], blocks: {}, error: null, loaded: true })
  useAgentAccountsStore.setState({
    accounts: [
      { id: 'a', agentId: 'claude-code', name: 'A', configDir: 'C:/a' },
      { id: 'b', agentId: 'claude-code', name: 'B', configDir: 'C:/b' }
    ],
    statuses: { 'claude-code:a': { state: 'connected' }, 'claude-code:': { state: 'connected' }, 'claude-code:b': { state: 'connected' } }
  })
  useAccountUsageStore.setState({ byAccount: { 'claude-code:a': sample(95), 'claude-code:': sample(10), 'claude-code:b': sample(10) } })
})

it('mirrors the Rust file and rereads after every write', async () => {
  vi.mocked(listAccountPools).mockResolvedValue({ pools: [pool], blocks: { a: NOW + 1 } })
  vi.mocked(saveAccountPool).mockResolvedValue(pool)
  const store = useAccountPoolStore.getState()
  await store.refresh()
  expect(useAccountPoolStore.getState()).toMatchObject({ pools: [pool], blocks: { a: NOW + 1 }, error: null })
  await store.save({ name: 'Work', provider: 'claude-code', members: ['a'] })
  await store.remove('p')
  await store.setBlock(null, NOW + 5)
  expect(deleteAccountPool).toHaveBeenCalledWith('p', pool)
  expect(setAccountBlock).toHaveBeenCalledWith(undefined, NOW + 5, undefined)
  expect(listAccountPools).toHaveBeenCalledTimes(4)
})

it('discards an old login’s pending maximum and list read before a shorter new limit', async () => {
  const login = (identity: string) => useAgentAccountsStore.setState(s => ({
    statuses: { ...s.statuses, 'claude-code:a': { state: 'connected', identity } }
  }))
  const store = useAccountPoolStore.getState()
  login('A')
  let resolve!: (file: { pools: AccountPool[], blocks: Record<string, number> }) => void
  const old = new Promise<{ pools: AccountPool[], blocks: Record<string, number> }>(done => { resolve = done })
  vi.mocked(listAccountPools).mockReturnValueOnce(old).mockResolvedValue({ pools: [pool], blocks: { a: NOW + 50 } })
  const read = store.refresh()
  const first = store.setBlock('a', NOW + 100, 'A')
  login('C')
  expect(useAccountPoolStore.getState().blocks.a).toBeUndefined()
  const second = store.setBlock('a', NOW + 50, 'C')
  expect(useAccountPoolStore.getState().blocks.a).toBe(NOW + 50)
  resolve({ pools: [pool], blocks: { a: NOW + 100 } })
  await Promise.all([read, first, second])
  expect(setAccountBlock).toHaveBeenLastCalledWith('a', NOW + 50, 'C')
  expect(useAccountPoolStore.getState().blocks.a).toBe(NOW + 50)
})

it('revokes an optimistic reservation after a native login mismatch', async () => {
  vi.mocked(listAccountPools).mockResolvedValue({ pools: [pool], blocks: {} })
  vi.mocked(setAccountBlock).mockRejectedValue(new Error('Account login changed'))
  const task = useAccountPoolStore.getState().setBlock('a', NOW + 100, 'original')
  expect(useAccountPoolStore.getState().blocks.a).toBe(NOW + 100)
  await expect(task).rejects.toThrow('login changed')
  expect(setAccountBlock).toHaveBeenCalledWith('a', NOW + 100, 'original')
  expect(useAccountPoolStore.getState().blocks.a).toBeUndefined()
})

it('rejects a stale hard limit before touching the replacement login', async () => {
  useAgentAccountsStore.setState({ statuses: { 'claude-code:a': { state: 'connected', identity: 'new' } } })
  await expect(useAccountPoolStore.getState().setBlock('a', NOW + 100, 'old')).rejects.toThrow('login changed')
  expect(setAccountBlock).not.toHaveBeenCalled()
  expect(useAccountPoolStore.getState().blocks.a).toBeUndefined()
})

it('keeps the last state and reports a read error', async () => {
  useAccountPoolStore.setState({ pools: [pool] })
  vi.mocked(listAccountPools).mockRejectedValue('Invalid account pool file')
  await useAccountPoolStore.getState().refresh()
  expect(useAccountPoolStore.getState()).toMatchObject({ pools: [pool], error: 'Invalid account pool file' })
})

it('starts a new pooled pane on the first usable member, the default as undefined', () => {
  useAccountPoolStore.setState({ pools: [pool] })
  expect(pickPoolStart('p', NOW)).toEqual({ accountId: undefined })
  useAccountPoolStore.setState({ blocks: { '': NOW + 60_000 } })
  expect(pickPoolStart('p', NOW)).toEqual({ accountId: 'b' })
  expect(pickPoolStart('unknown', NOW)).toBeUndefined()
})

it('fetches only the login states never checked', async () => {
  useAccountPoolStore.setState({ pools: [pool] })
  useAgentAccountsStore.setState({ statuses: { 'claude-code:a': { state: 'connected' } } })
  vi.mocked(getAccountStatus).mockResolvedValue({ state: 'connected' })
  await useAccountPoolStore.getState().refreshPoolStatuses('p')
  expect(vi.mocked(getAccountStatus).mock.calls).toEqual([['claude-code', undefined, false], ['claude-code', 'b', false]])
})

it('rereads the pools when a profile is deleted', async () => {
  vi.mocked(listAccountPools).mockResolvedValue({ pools: [], blocks: {} })
  useAgentAccountsStore.setState({ accounts: [{ id: 'b', agentId: 'claude-code', name: 'B', configDir: 'C:/b' }] })
  await Promise.resolve()
  expect(listAccountPools).toHaveBeenCalledTimes(1)
})

it('polls pooled Claude members without a running pane and keeps the base interval without usage', async () => {
  vi.useFakeTimers({ now: NOW })
  try {
    useAccountPoolStore.setState({ pools: [{ ...pool, members: ['a', 'b', 'c'] }] })
    useAccountUsageStore.setState({ byAccount: { 'claude-code:c': { ...sample(20), at: NOW } } })
    vi.mocked(getAccountStatus).mockImplementation(async (_agent, id) =>
      id === 'a' ? { state: 'connected', usage: sample(40) } : { state: 'connected' })
    let running = new Set<string | null>(['c'])
    const stop = startPoolUsagePoll(() => running)
    await vi.advanceTimersByTimeAsync(0)
    // 'c' has a running pane with a fresh sample: its mod reports, no poll.
    expect(vi.mocked(getAccountStatus).mock.calls).toEqual([['claude-code', 'a', true], ['claude-code', 'b', true]])
    expect(useAccountUsageStore.getState().byAccount['claude-code:a']?.fiveHour?.pct).toBe(40)
    expect(useAccountUsageStore.getState().byAccount['claude-code:b']).toBeUndefined()
    vi.mocked(getAccountStatus).mockClear()
    // 'b' (connected, no usage: expired token) is no failure: due again
    // after the base interval like 'a'; 'c' lost its pane and polls too.
    running = new Set()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(vi.mocked(getAccountStatus).mock.calls.map(c => c[1]).sort()).toEqual(['a', 'b', 'c'])
    vi.mocked(getAccountStatus).mockClear()
    // 'a' got a pane and its sample is fresh: it stops polling.
    useAccountUsageStore.setState({ byAccount: { ...useAccountUsageStore.getState().byAccount, 'claude-code:a': { ...sample(40), at: NOW + 10 * 60_000 } } })
    running = new Set(['a'])
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(vi.mocked(getAccountStatus).mock.calls.map(c => c[1]).sort()).toEqual(['b', 'c'])
    stop()
    vi.mocked(getAccountStatus).mockClear()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(getAccountStatus).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

it('backs off only when the status call fails', async () => {
  vi.useFakeTimers({ now: NOW })
  try {
    useAccountPoolStore.setState({ pools: [{ ...pool, members: ['b'] }] })
    useAccountUsageStore.setState({ byAccount: {} })
    vi.mocked(getAccountStatus).mockRejectedValue(new Error('gone'))
    const stop = startPoolUsagePoll(() => new Set())
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(getAccountStatus).toHaveBeenCalledTimes(2)
    // Two failures: next try after 10 min, not 5.
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(getAccountStatus).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(getAccountStatus).toHaveBeenCalledTimes(3)
    stop()
  } finally {
    vi.useRealTimers()
  }
})

it('polls a member whose running pane does not report (stale sample)', async () => {
  vi.useFakeTimers({ now: NOW })
  try {
    useAccountPoolStore.setState({ pools: [{ ...pool, members: ['a'] }] })
    useAccountUsageStore.setState({ byAccount: { 'claude-code:a': { ...sample(20), at: NOW - 11 * 60_000 } } })
    vi.mocked(getAccountStatus).mockResolvedValue({ state: 'connected' })
    const stop = startPoolUsagePoll(() => new Set(['a']))
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.mocked(getAccountStatus).mock.calls).toEqual([['claude-code', 'a', true]])
    stop()
  } finally {
    vi.useRealTimers()
  }
})

it('suspends picks and polling on a failed post-delete read until recovery', async () => {
  useAccountPoolStore.setState({ pools: [pool] })
  vi.mocked(listAccountPools).mockRejectedValueOnce('broken')
  await expect(useAccountPoolStore.getState().remove('p')).rejects.toThrow('broken')
  expect(useAccountPoolStore.getState().loaded).toBe(false)
  expect(pickPoolStart('p', NOW)).toBeUndefined()
  const stop = startPoolUsagePoll(() => new Set())
  try { expect(getAccountStatus).not.toHaveBeenCalled() } finally { stop() }
})

it('reserves the maximum block immediately and honours an explicit clear', async () => {
  const store = useAccountPoolStore.getState()
  vi.mocked(listAccountPools).mockResolvedValue({ pools: [pool], blocks: { a: NOW + 100 } })
  const a = store.setBlock('a', NOW + 100)
  const b = store.setBlock('a', NOW + 10)
  expect(useAccountPoolStore.getState().blocks.a).toBe(NOW + 100)
  await Promise.all([a, b])
  vi.mocked(listAccountPools).mockResolvedValue({ pools: [pool], blocks: {} })
  await store.setBlock('a')
  expect(useAccountPoolStore.getState().blocks.a).toBeUndefined()
})

it('rereads populated local login states on demand', async () => {
  useAccountPoolStore.setState({ pools: [pool] })
  vi.mocked(getAccountStatus).mockResolvedValue({ state: 'loggedOut' })
  await useAccountPoolStore.getState().refreshPoolStatuses('p', true)
  expect(getAccountStatus).toHaveBeenCalledTimes(3)
  expect(vi.mocked(getAccountStatus).mock.calls.every(c => !c[2])).toBe(true)
  expect(useAccountUsageStore.getState().byAccount).toEqual({})
})

it('keeps polling every five minutes during a relay outage after successful responses', async () => {
  vi.useFakeTimers({ now: NOW })
  useAccountPoolStore.setState({ pools: [{ ...pool, members: ['a'] }] })
  useAccountUsageStore.setState({ byAccount: {} })
  vi.mocked(getAccountStatus).mockImplementation(async () => ({ state: 'connected', usage: { ...sample(25), at: Date.now() } }))
  const stop = startPoolUsagePoll(() => new Set(['a']))
  try {
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(getAccountStatus).toHaveBeenCalledTimes(3)
  } finally { stop(); vi.useRealTimers() }
})

it('does not continue on a rejected forced credential check', async () => {
  useAccountPoolStore.setState({ pools: [pool] })
  vi.mocked(getAccountStatus).mockRejectedValue(new Error('unreadable'))
  await expect(useAccountPoolStore.getState().refreshPoolStatuses('p', true)).rejects.toThrow('verify')
})

it('does not revive a deleted pool from an older pending list read', async () => {
  let complete!: (file: { pools: AccountPool[]; blocks: {} }) => void
  const prior = new Promise<{ pools: AccountPool[]; blocks: {} }>(resolve => { complete = resolve })
  vi.mocked(listAccountPools).mockReturnValueOnce(prior).mockRejectedValueOnce('broken')
  useAccountPoolStore.setState({ pools: [pool] })
  const store = useAccountPoolStore.getState()
  const read = store.refresh()
  const removal = store.remove('p')
  await Promise.resolve()
  complete({ pools: [pool], blocks: {} })
  await read
  await expect(removal).rejects.toThrow('broken')
  expect(useAccountPoolStore.getState().pools).toEqual([])
})

it('accepts a shorter new block after an explicit clear queued between writes', async () => {
  useAccountPoolStore.setState({ pools: [pool], blocks: { a: NOW + 100 } })
  let until: number | undefined
  vi.mocked(setAccountBlock).mockImplementation(async (_, time) => { until = time })
  vi.mocked(listAccountPools).mockImplementation(async () => ({ pools: [pool], blocks: until ? { a: until } : {} as Record<string, number> }))
  const store = useAccountPoolStore.getState()
  await Promise.all([store.setBlock('a'), store.setBlock('a', NOW + 50)])
  expect(useAccountPoolStore.getState().blocks.a).toBe(NOW + 50)
})
