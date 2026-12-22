import { accountUsageKey, dropExpiredWindows, type UsageWindow } from '@/lib/account-usage'
import { useAccountUsageStore } from '@/store/account-usage-store'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { launchOptions, resolveLaunch } from './launch'
import { poolCatalog } from './pools'
import { profileDirectory } from './profile'
import type { LaunchAgent, RemoteUsage } from './protocol'

function sample(agent: string, accountId: string | undefined, now: number): RemoteUsage | undefined {
  if (accountId !== undefined && !profileDirectory(agent, accountId)) return
  const raw = useAccountUsageStore.getState().byAccount[accountUsageKey(agent, accountId)]
  if (!raw || !Number.isSafeInteger(raw.at) || raw.at <= 0 || raw.at > now) return
  const live = dropExpiredWindows(raw, now)
  // Rebuild every field. The store can contain older localStorage payloads.
  function window(w: UsageWindow | null | undefined, hours: number) {
    if (!w) return
    const { resetsAt, pct } = w
    if (resetsAt == null) return { pct }
    if (Number.isFinite(resetsAt) && resetsAt * 1000 > now && resetsAt * 1000 <= raw.at + hours * 3600000 + 60000)
      return { pct, resetsAt }
  }
  const fiveHour = window(live?.fiveHour, 5)
  const sevenDay = window(live?.sevenDay, 168)
  if (fiveHour || sevenDay) return { at: raw.at, fiveHour, sevenDay }
}

export function usageCatalog(options: LaunchAgent[]): LaunchAgent[] {
  const now = Date.now()
  return options.map(({ agent, accounts }) => ({
    agent, usageAvailable: true, ...(agent === 'claude-code' && { pools: poolCatalog() }),
    accounts: accounts.map(row => ({
      ...row, usage: sample(agent, resolveLaunch(agent, row.id).profile?.accountId, now),
    })),
  }))
}

// Explicit picker opens only. One serial pass over the capped catalog at
// most once a minute, stopping on disconnect or catalog replacement.
// Claude already receives status-line and policy-controlled pool samples.
let nextRefresh = 0
let refreshing = false
export function refreshUsage(active: () => boolean) {
  const options = launchOptions()
  const rows = options.find(row => row.agent === 'codex')?.accounts
  if (!rows || refreshing || Date.now() < nextRefresh) return
  refreshing = true
  nextRefresh = Date.now() + 60000
  async function read() {
    for (const row of rows ?? []) {
      if (!active() || launchOptions() !== options) break
      const account = resolveLaunch('codex', row.id).profile?.accountId
      if (account === undefined || profileDirectory('codex', account))
        await useAgentAccountsStore.getState().refreshStatus('codex', account, false)
    }
  }
  void read().catch(() => {}).finally(() => { refreshing = false })
}
