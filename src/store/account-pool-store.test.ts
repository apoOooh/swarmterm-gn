import { beforeEach, expect, it, vi } from 'vitest'
import { deleteAccountPool, getAccountStatus, listAccountPools, saveAccountPool, setAccountBlock, type AccountPool } from '@/tauri/accounts'
import { pickPoolStart, useAccountPoolStore } from './account-pool-store'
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
  useAccountPoolStore.setState({ pools: [], blocks: {}, error: null })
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
  expect(deleteAccountPool).toHaveBeenCalledWith('p')
  expect(setAccountBlock).toHaveBeenCalledWith(undefined, NOW + 5)
  expect(listAccountPools).toHaveBeenCalledTimes(4)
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
  expect(vi.mocked(getAccountStatus).mock.calls).toEqual([['claude-code', undefined], ['claude-code', 'b']])
})

it('rereads the pools when a profile is deleted', async () => {
  vi.mocked(listAccountPools).mockResolvedValue({ pools: [], blocks: {} })
  useAgentAccountsStore.setState({ accounts: [{ id: 'b', agentId: 'claude-code', name: 'B', configDir: 'C:/b' }] })
  await Promise.resolve()
  expect(listAccountPools).toHaveBeenCalledTimes(1)
})
