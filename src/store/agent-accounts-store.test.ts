import { useAccountUsageStore } from './account-usage-store'
import { beforeEach, expect, it, vi } from 'vitest'
import { deleteAgentAccount, getAccountStatus, getDefaultAccountNames, listAgentAccounts, saveAgentAccount, setDefaultAccountName, type AgentAccount } from '@/tauri/accounts'
import { refreshClaudeEventLogin, useAgentAccountsStore } from './agent-accounts-store'

vi.mock('@/tauri/accounts', () => ({
  listAgentAccounts: vi.fn(), saveAgentAccount: vi.fn(), deleteAgentAccount: vi.fn(), getAccountStatus: vi.fn(),
  getDefaultAccountNames: vi.fn(), setDefaultAccountName: vi.fn()
}))

const account: AgentAccount = { id: 'profile-1', agentId: 'codex', name: 'Work', configDir: '/profiles/work' }
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(getDefaultAccountNames).mockResolvedValue({})
  useAgentAccountsStore.setState({ accounts: [], error: null, defaultNames: {} })
})

it('shares a local login reread between usage and limit events, then checks again on later changes', async () => {
  vi.mocked(getAccountStatus).mockResolvedValue({ state: 'connected', identity: 'c'.repeat(64) })
  await Promise.all([refreshClaudeEventLogin('work'), refreshClaudeEventLogin('work')])
  expect(getAccountStatus).toHaveBeenCalledExactlyOnceWith('claude-code', 'work', false)
  await refreshClaudeEventLogin('work')
  expect(getAccountStatus).toHaveBeenCalledTimes(2)
})

it('distinguishes an unresolved first read from an empty inventory', async () => {
  const pending = deferred<AgentAccount[]>()
  vi.mocked(listAgentAccounts).mockReturnValueOnce(pending.promise)
  const { refresh, isRefreshing } = useAgentAccountsStore.getState()
  const started = refresh()
  expect(isRefreshing()).toBe(true)
  pending.resolve([])
  await started
  expect(isRefreshing()).toBe(false)
})

it('renames the default profile and rereads the stored labels', async () => {
  vi.mocked(listAgentAccounts).mockResolvedValue([])
  vi.mocked(setDefaultAccountName).mockResolvedValue({ codex: 'Personal' })
  vi.mocked(getDefaultAccountNames).mockResolvedValue({ codex: 'Personal' })
  await useAgentAccountsStore.getState().renameDefault('codex', 'Personal')
  expect(setDefaultAccountName).toHaveBeenCalledWith('codex', 'Personal')
  expect(useAgentAccountsStore.getState().defaultNames).toEqual({ codex: 'Personal' })
})

it('keeps profiles and the last default labels when the names file is unreadable', async () => {
  useAgentAccountsStore.setState({ defaultNames: { codex: 'Personal' } })
  vi.mocked(listAgentAccounts).mockResolvedValue([account])
  vi.mocked(getDefaultAccountNames).mockRejectedValue(new Error('Invalid default account names file'))
  await useAgentAccountsStore.getState().refresh()
  expect(useAgentAccountsStore.getState().accounts).toEqual([account])
  expect(useAgentAccountsStore.getState().defaultNames).toEqual({ codex: 'Personal' })
  expect(useAgentAccountsStore.getState().error).toBeNull()
})

it('coalesces simultaneous refreshes but always rereads on a later explicit refresh', async () => {
  const pending = deferred<AgentAccount[]>()
  vi.mocked(listAgentAccounts).mockReturnValueOnce(pending.promise).mockResolvedValue([{ ...account }])
  const refresh = useAgentAccountsStore.getState().refresh
  const first = refresh()
  const second = refresh()
  expect(second).toBe(first)
  expect(listAgentAccounts).toHaveBeenCalledTimes(1)
  pending.resolve([account])
  await Promise.all([first, second])
  await refresh()
  expect(listAgentAccounts).toHaveBeenCalledTimes(2)
})

it('retains unchanged metadata references without notifying subscribers', async () => {
  useAgentAccountsStore.setState({ accounts: [account] })
  const original = useAgentAccountsStore.getState().accounts
  const subscriber = vi.fn()
  const unsubscribe = useAgentAccountsStore.subscribe(subscriber)
  try {
    vi.mocked(listAgentAccounts).mockResolvedValue([{ ...account }])
    await useAgentAccountsStore.getState().refresh()
    expect(useAgentAccountsStore.getState().accounts).toBe(original)
    expect(subscriber).not.toHaveBeenCalled()
  } finally { unsubscribe() }
})

it.each(['id', 'agentId', 'name', 'configDir'] as const)('publishes a changed %s', async field => {
  useAgentAccountsStore.setState({ accounts: [account] })
  const next = { ...account, [field]: field === 'agentId' ? 'claude-code' : 'changed' } as AgentAccount
  vi.mocked(listAgentAccounts).mockResolvedValue([next])
  await useAgentAccountsStore.getState().refresh()
  expect(useAgentAccountsStore.getState().accounts).toEqual([next])
  expect(useAgentAccountsStore.getState().accounts[0]).toBe(next)
})

it('retains accounts on error, suppresses repeated errors, and retries successfully', async () => {
  useAgentAccountsStore.setState({ accounts: [account] })
  const original = useAgentAccountsStore.getState().accounts
  const subscriber = vi.fn()
  const unsubscribe = useAgentAccountsStore.subscribe(subscriber)
  try {
    vi.mocked(listAgentAccounts).mockRejectedValue(new Error('unavailable'))
    await useAgentAccountsStore.getState().refresh()
    await useAgentAccountsStore.getState().refresh()
    expect(subscriber).toHaveBeenCalledTimes(1)
    expect(useAgentAccountsStore.getState().accounts).toBe(original)
    vi.mocked(listAgentAccounts).mockResolvedValue([{ ...account }])
    await useAgentAccountsStore.getState().refresh()
    expect(useAgentAccountsStore.getState().error).toBeNull()
    expect(useAgentAccountsStore.getState().accounts).toBe(original)
    expect(subscriber).toHaveBeenCalledTimes(2)
  } finally { unsubscribe() }
})

it.each(['save', 'remove'] as const)('rereads after %s when an earlier refresh returns stale metadata', async mutation => {
  const pending = deferred<AgentAccount[]>()
  const updated = mutation === 'save' ? [{ ...account, name: 'Renamed' }] : []
  vi.mocked(listAgentAccounts).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(updated)
  vi.mocked(saveAgentAccount).mockResolvedValue(account)
  vi.mocked(deleteAgentAccount).mockResolvedValue(undefined)
  const state = useAgentAccountsStore.getState()
  const earlierRefresh = state.refresh()
  const write = mutation === 'save' ? state.save({ ...account, name: 'Renamed' }) : state.remove(account.id)
  await Promise.resolve()
  expect(listAgentAccounts).toHaveBeenCalledTimes(1)
  pending.resolve([account])
  await Promise.all([earlierRefresh, write])
  expect(listAgentAccounts).toHaveBeenCalledTimes(2)
  expect(useAgentAccountsStore.getState().accounts).toEqual(updated)
})

it('save returns the stored profile even when the reread fails', async () => {
  // The wizard logs into the returned profile; it must never fall back to
  // the default login because a list refresh went wrong.
  vi.mocked(saveAgentAccount).mockResolvedValue(account)
  vi.mocked(listAgentAccounts).mockRejectedValue(new Error('io'))
  await expect(useAgentAccountsStore.getState().save({ agentId: 'codex', name: 'Work' })).resolves.toEqual(account)
})

it('stops watching a login once its profile is gone', async () => {
  vi.useFakeTimers()
  try {
    useAgentAccountsStore.setState({ accounts: [account] })
    vi.mocked(getAccountStatus).mockResolvedValue({ state: 'loggedOut' })
    useAgentAccountsStore.getState().watchLogin('codex', account.id)
    await vi.advanceTimersByTimeAsync(3000)
    expect(getAccountStatus).toHaveBeenCalledTimes(1)
    useAgentAccountsStore.setState({ accounts: [] })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(getAccountStatus).toHaveBeenCalledTimes(1)
  } finally { vi.useRealTimers() }
})

it('never revives a signed-out profile from a late poll', async () => {
  const poll = deferred<{ state: 'connected'; usage: { at: number; fiveHour: { pct: number } } }>()
  vi.mocked(getAccountStatus).mockReturnValueOnce(poll.promise).mockResolvedValue({ state: 'loggedOut' })
  const refresh = useAgentAccountsStore.getState().refreshStatus
  const older = refresh('claude-code', undefined, true)
  await refresh('claude-code')
  poll.resolve({ state: 'connected', usage: { at: 15, fiveHour: { pct: 1 } } })
  await older
  expect(useAgentAccountsStore.getState().statuses['claude-code:'].state).toBe('loggedOut')
  expect(useAccountUsageStore.getState().byAccount['claude-code:']).toBeUndefined()
})

it('prevents a poll started before a pane reading from overwriting it', async () => {
  vi.mocked(getAccountStatus).mockResolvedValue({ state: 'connected', usage: { at: 100, fiveHour: { pct: 1 } } })
  const poll = useAgentAccountsStore.getState().refreshStatus('claude-code', 'b', true)
  useAccountUsageStore.getState().apply('claude-code', 'b', { at: 50, fiveHour: { pct: 99 } })
  await poll
  expect(useAccountUsageStore.getState().byAccount['claude-code:b'].fiveHour?.pct).toBe(99)
})

it.each([
  ['fiveHour', 'sevenDay'],
  ['sevenDay', 'fiveHour']
] as const)('a pane update to %s does not discard the outstanding %s poll', async (pane, other) => {
  const accountId = 'both-' + pane
  const key = 'claude-code:' + accountId
  const apply = useAccountUsageStore.getState().apply
  apply('claude-code', accountId, { at: 10, fiveHour: { pct: 10 }, sevenDay: { pct: 10 } })
  vi.mocked(getAccountStatus).mockResolvedValue({ state: 'connected', usage: {
    at: 100, [pane]: { pct: 1 }, [other]: { pct: 100 }
  } })
  const poll = useAgentAccountsStore.getState().refreshStatus('claude-code', accountId, true)
  apply('claude-code', accountId, { at: 50, [pane]: { pct: 77 }, source: 'pane' })
  await poll
  expect(useAccountUsageStore.getState().byAccount[key]).toMatchObject({
    at: 100, source: 'provider', [pane]: { pct: 77, source: 'pane', sampledAt: 50 }, [other]: { pct: 100 }
  })
})

it('waits for changed credentials and drops usage on identity changes only', async () => {
  vi.useFakeTimers()
  try {
    const old = { state: 'connected' as const, identity: 'old', revision: '1' }
    useAgentAccountsStore.setState({ statuses: { 'claude-code:': old } })
    useAccountUsageStore.setState({ byAccount: { 'claude-code:': { at: Date.now(), fiveHour: { pct: 95 } } } })
    vi.mocked(getAccountStatus).mockResolvedValueOnce(old).mockResolvedValue({ ...old, revision: '2', identity: 'new' })
    useAgentAccountsStore.getState().watchLogin('claude-code')
    await vi.advanceTimersByTimeAsync(3000)
    expect(useAccountUsageStore.getState().byAccount['claude-code:'].fiveHour?.pct).toBe(95)
    await vi.advanceTimersByTimeAsync(9000)
    expect(getAccountStatus).toHaveBeenCalledTimes(2)
    expect(useAccountUsageStore.getState().byAccount['claude-code:']).toBeUndefined()
  } finally { vi.useRealTimers() }
})

it('discards deleted profiles and pending observations even on a failed metadata reread', async () => {
  const key = 'codex:' + account.id
  useAgentAccountsStore.setState({ accounts: [account], statuses: { [key]: { state: 'connected' } } })
  useAccountUsageStore.setState({ byAccount: { [key]: { at: Date.now(), fiveHour: { pct: 95 } } } })
  const pending = deferred<{ state: 'connected' }>()
  vi.mocked(getAccountStatus).mockReturnValueOnce(pending.promise)
  vi.mocked(listAgentAccounts).mockRejectedValue(new Error('unreadable'))
  const check = useAgentAccountsStore.getState().refreshStatus('codex', account.id)
  await useAgentAccountsStore.getState().remove(account.id)
  pending.resolve({ state: 'connected' })
  await check
  expect(useAgentAccountsStore.getState().statuses[key]).toBeUndefined()
  expect(useAccountUsageStore.getState().byAccount[key]).toBeUndefined()
})
