import { getTerminalStartedAt } from '@/lib/terminal-registry'
import { accountUsageKey, dropExpiredWindows, type UsageWindow } from '@/lib/account-usage'
import { useAccountUsageStore } from '@/store/account-usage-store'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { launchOptions, resolveLaunch } from './launch'
import { poolCatalog } from './pools'
import { remoteCodexUsage } from '@/tauri/remote-commands'
import { observeProfile, profileDirectory } from './profile'
import type { LaunchAgent, RemoteUsage } from './protocol'

function sample(agent: string, accountId: string | undefined, now: number): RemoteUsage | undefined {
  if (accountId !== undefined && !profileDirectory(agent, accountId)) return
  const key = accountUsageKey(agent, accountId)
  const { statuses, error } = useAgentAccountsStore.getState()
  if (error || (statuses[key] && statuses[key].state !== 'connected')) return
  const raw = useAccountUsageStore.getState().byAccount[key]
  if (agent === 'codex' && statuses[key]?.plan === 'API key') return
  if (raw?.identity && statuses[key]?.identity && raw.identity !== statuses[key].identity) return
  if (!raw || !Number.isSafeInteger(raw.at) || raw.at <= 0 || raw.at > now) return
  const live = dropExpiredWindows(raw, now)
  // Rebuild every field. The store can contain older localStorage payloads.
  function window(w: UsageWindow | null | undefined, hours: number) {
    if (!w) return
    const { resetsAt, pct } = w
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) return
    if (resetsAt == null) return { pct }
    if (Number.isFinite(resetsAt) && resetsAt * 1000 > now && resetsAt * 1000 <= raw.at + hours * 3600000 + 60000)
      return { pct, resetsAt }
  }
  const fiveHour = window(live?.fiveHour, 5)
  const sevenDay = window(live?.sevenDay, 168)
  // A single age label covers both windows in older clients. Never label
  // a retained weekly observation as fresh after a five-hour-only update.
  if (fiveHour || sevenDay) return {
    at: Math.min(fiveHour ? live?.fiveHour?.sampledAt ?? raw.at : raw.at,
      sevenDay ? live?.sevenDay?.sampledAt ?? raw.at : raw.at),
    fiveHour, sevenDay,
  }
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

export type UsageCursor = { version?: string; directory?: string; last?: number; reading?: boolean }

// Piggyback on Remote's one-second inventory. Never hold up chat on disk IO.
// Only new token_count events from this exact session can update the account.
export async function watchUsage(cursor: UsageCursor, tid: string, session: string, account: string | undefined, priority: boolean, current: () => boolean) {
  if (cursor.reading || (cursor.last !== undefined && performance.now() - cursor.last < (priority ? 900 : 9900))) return
  cursor.reading = true
  cursor.last = performance.now()
  let profile: ReturnType<typeof observeProfile>
  try {
    // Account transfers copy the old transcript. Only trust this PTY's lifetime.
    const started = getTerminalStartedAt(tid)
    if (!started) return
    profile = observeProfile('codex', account)
    const directory = profileDirectory('codex', account)
    const key = accountUsageKey('codex', account)
    const status = () => useAgentAccountsStore.getState().statuses[key]
    const before = status()
    const update = await remoteCodexUsage(session, account, directory === cursor.directory ? cursor.version : undefined)
    if (!update || !current() || (profile && !profile.current())) return
    const [version, sample, identity] = update
    const after = status()
    if (!identity || before !== after || (after && (after.state !== 'connected' || after.plan === 'API key' ||
      (after.identity && after.identity !== identity)))) return
    const cached = useAccountUsageStore.getState().byAccount[accountUsageKey('codex', account)]
    if (sample && sample.at >= started && sample.at <= Date.now() && sample.at !== cached?.at) {
      useAccountUsageStore.getState().apply('codex', account, { ...sample, identity })
    }
    cursor.version = version
    cursor.directory = directory
  } catch {
    // A missing rollout or profile must not take down the inventory.
  } finally {
    profile?.unsubscribe()
    cursor.reading = false
  }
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
