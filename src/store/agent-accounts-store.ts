import { create } from 'zustand'
import { listAgentAccounts, saveAgentAccount, deleteAgentAccount, getAccountStatus, getDefaultAccountNames, setDefaultAccountName, type AccountStatus, type AgentAccount, type DefaultAccountNames, type SaveAgentAccount } from '@/tauri/accounts'
import { accountUsageKey } from '@/lib/account-usage'
import { useAccountUsageStore } from '@/store/account-usage-store'

/** Login watch after the wizard opens a login pane: poll until connected. */
const LOGIN_POLL_MS = 3000
const LOGIN_WATCH_MS = 5 * 60_000

interface AccountsState {
  accounts: AgentAccount[]
  error: string | null
  refresh: () => Promise<void>
  /** Resolves with the stored profile (from the write, not the reread). */
  save: (account: SaveAgentAccount) => Promise<AgentAccount>
  remove: (id: string) => Promise<void>
  /** Labels of the per-agent default profiles (absent = "Default"). */
  defaultNames: DefaultAccountNames
  /** An empty name restores "Default". */
  renameDefault: (agentId: AgentAccount['agentId'], name: string) => Promise<void>
  /** Keyed by `accountUsageKey`; absent = not checked yet. */
  statuses: Record<string, AccountStatus>
  /** `liveUsage`: Claude usage from its endpoint as well (pool poller). */
  refreshStatus: (agentId: AgentAccount['agentId'], accountId?: string, liveUsage?: boolean) => Promise<AccountStatus | undefined>
  watchLogin: (agentId: AgentAccount['agentId'], accountId?: string) => void
}
function sameNames(a: DefaultAccountNames, b: DefaultAccountNames): boolean {
  return a['claude-code'] === b['claude-code'] && a.codex === b.codex
}
function sameAccounts(previous: AgentAccount[], next: AgentAccount[]): boolean {
  return previous.length === next.length && previous.every((account, index) => {
    const other = next[index]
    return account.id === other.id && account.agentId === other.agentId &&
      account.name === other.name && account.configDir === other.configDir
  })
}

export const useAgentAccountsStore = create<AccountsState>((set, get) => {
  let inFlight: Promise<void> | null = null
  const refreshAfterMutation = async (): Promise<void> => {
    // A read started before the write may return stale metadata. Finish it,
    // then explicitly read again rather than joining that earlier request.
    if (inFlight) await inFlight
    await get().refresh()
  }
  const watches = new Map<string, ReturnType<typeof setTimeout>>()
  return {
    accounts: [], error: null, statuses: {}, defaultNames: {},
    refreshStatus: async (agentId, accountId, liveUsage = false) => {
      try {
        const status = await getAccountStatus(agentId, accountId, liveUsage)
        set(s => ({ statuses: { ...s.statuses, [accountUsageKey(agentId, accountId)]: status } }))
        // Codex usage comes from its rollout files, pooled Claude usage from
        // the live poll; both join the store the status line feeds, where
        // the newer sample wins.
        if (status.usage) useAccountUsageStore.getState().apply(agentId, accountId, status.usage)
        return status
      } catch {
        // Fail-open: a removed profile or unreadable folder just stays grey.
        return undefined
      }
    },
    watchLogin: (agentId, accountId) => {
      const key = accountUsageKey(agentId, accountId)
      clearTimeout(watches.get(key))
      const deadline = Date.now() + LOGIN_WATCH_MS
      const tick = (): void => {
        // A profile removed mid-login has nothing left to watch.
        if (accountId && !get().accounts.some(a => a.id === accountId)) { watches.delete(key); return }
        void get().refreshStatus(agentId, accountId).then(status => {
          if (status?.state === 'connected' || Date.now() > deadline) { watches.delete(key); return }
          watches.set(key, setTimeout(tick, LOGIN_POLL_MS))
        })
      }
      watches.set(key, setTimeout(tick, LOGIN_POLL_MS))
    },
    refresh: () => {
      if (inFlight) return inFlight
      const request = Promise.all([
        listAgentAccounts(),
        // A broken names file must not hide the profiles; keep the last labels.
        getDefaultAccountNames().catch(() => get().defaultNames)
      ]).then(([accounts, names]) => {
        const current = get()
        const unchanged = sameAccounts(current.accounts, accounts)
        const namesUnchanged = sameNames(current.defaultNames, names)
        if (!unchanged || !namesUnchanged || current.error !== null) {
          set({ accounts: unchanged ? current.accounts : accounts, defaultNames: namesUnchanged ? current.defaultNames : names, error: null })
        }
      }).catch(error => {
        const message = String(error)
        if (get().error !== message) set({ error: message })
      }).finally(() => {
        if (inFlight === request) inFlight = null
      })
      inFlight = request
      return request
    },
    save: async account => { const saved = await saveAgentAccount(account); await refreshAfterMutation(); return saved },
    remove: async id => { await deleteAgentAccount(id); await refreshAfterMutation() },
    renameDefault: async (agentId, name) => { await setDefaultAccountName(agentId, name); await refreshAfterMutation() }
  }
})
