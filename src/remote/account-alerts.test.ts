import { expect, test, vi } from 'vitest'
import type { AccountUsage } from '@/lib/account-usage'
import type { AccountStatus } from '@/tauri/accounts'
import type { Response } from './protocol'
import { reportPoolAlert } from '@/lib/pool-alerts'

const f = vi.hoisted(() => {
  const account = 'claude-code:'
  const statuses: Record<string, AccountStatus> = {}
  const byAccount: Record<string, AccountUsage> = {}
  const changed = new Set<() => void>()
  const subscribe = (fn: () => void) => changed.add(fn)
  return {
    account, statuses, byAccount, subscribe, changed,
    scan: () => changed.forEach(fn => fn()),
    pairing: 'pair-one',
    send: vi.fn(), settle: vi.fn(), replay: vi.fn(), observe: vi.fn(), listen: vi.fn(),
    options: [{agent:'claude-code', accounts:[{id:'profile', name:'Local label'}]}],
  }
})
vi.mock('./desktop', () => ({
  useRemote: {subscribe:f.subscribe}, alertPairing: () => f.pairing,
  registerAlertCatalog:f.observe, notifyPhone:f.send, settlePhone:f.settle, replayAccount:f.replay,
}))
vi.mock('./launch', () => ({launchOptions: () => f.options, resolveLaunch: () => ({profile:{}})}))
vi.mock('@/store/app-store', () => ({useAppStore:{getState:() => ({workspaces:[]})}}))
vi.mock('@/store/agent-accounts-store', () => ({
  useAgentAccountsStore: {subscribe:f.subscribe, getState:() => ({statuses:f.statuses, isRefreshing:() => false})},
}))
vi.mock('@/store/account-usage-store', () => ({
  useAccountUsageStore: {subscribe:f.subscribe, getState:() => ({byAccount:f.byAccount})},
}))
vi.mock('@/store/account-pool-store', () => ({
  useAccountPoolStore: {subscribe:f.subscribe, getState:() => ({loaded:false})},
}))
vi.mock('@/store/pool-rotation-store', () => ({usePoolRotationStore:{getState:() => ({get:() => undefined})}}))
vi.mock('@/lib/terminal-registry', () => ({getTerminalAccountId: () => undefined, getTerminalSpawnId: () => 'spawn'}))
vi.mock('@tauri-apps/api/event', () => ({listen:f.listen.mockResolvedValue(() => {})}))
import { startAccountAlerts } from './account-alerts'

test('alerts require current login evidence, settle on recovery and only replay outstanding blockers', async () => {
  vi.stubGlobal('window', {setInterval:vi.fn()})
  try {
    const now = Date.now()
    const sample = (pct:number, offset:number, identity='login') => {
      f.byAccount[f.account] = {identity, at:now+offset, fiveHour:{pct}}
      f.scan()
    }
    startAccountAlerts()
    const [catalog, replay] = f.observe.mock.calls[0] as [
      (rows: typeof f.options) => Promise<NonNullable<Response['alertAccounts']>>, () => void,
    ]
    sample(100,-4000,'other')
    await Promise.resolve()
    expect(await catalog(f.options)).toEqual([])
    f.statuses[f.account] = {state:'connected',identity:'login'}
    f.scan()
    await Promise.resolve()
    const first = (await catalog(f.options))[0]
    expect(first.id).toMatch(/^[a-f0-9]{64}$/)
    expect(f.send).not.toHaveBeenCalled()
    sample(70,-3000)
    await Promise.resolve()
    sample(93,-2000)
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(1))
    expect(f.send.mock.calls[0][2]).toEqual({event:'fiveWarn', from:70,to:93,account:first.id})
    replay()
    expect(f.replay).not.toHaveBeenCalled()
    sample(100,-1000)
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(2))
    expect(f.settle).toHaveBeenCalledWith('account', f.send.mock.calls[0][1])
    replay()
    expect(f.replay).toHaveBeenCalledTimes(1)
    reportPoolAlert('terminal',{kind:'exhausted'})
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(3))
    expect(f.send.mock.calls[2][2]).toEqual({event:'exhausted',account:first.id})
    reportPoolAlert('terminal')
    expect(f.settle).toHaveBeenCalledWith('account','rotation/terminal')
    f.statuses[f.account] = {state:'connected',identity:'next-login'}
    f.scan()
    await Promise.resolve()
    expect((await catalog(f.options))[0].id).not.toBe(first.id)
    replay()
    expect(f.replay).toHaveBeenCalledTimes(1)
    f.statuses[f.account] = {state:'loggedOut'}
    f.scan()
    await Promise.resolve()
    expect(f.send).toHaveBeenCalledTimes(3)
  } finally { vi.unstubAllGlobals() }
})
