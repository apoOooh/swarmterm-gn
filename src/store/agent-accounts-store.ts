import { create } from 'zustand'
import { listAgentAccounts, saveAgentAccount, deleteAgentAccount, getAccountStatus, getDefaultAccountNames, setDefaultAccountName, type AccountStatus, type AgentAccount, type DefaultAccountNames, type SaveAgentAccount } from '@/tauri/accounts'
import { accountUsageKey, type AccountUsage } from '@/lib/account-usage'
import { useAccountUsageStore } from '@/store/account-usage-store'

/** Login watch after the wizard opens a login pane: poll until connected. */
const LOGIN_POLL_MS = 3000
const LOGIN_WATCH_MS = 5 * 60_000

// A CLI /login can precede the next status poll. Usage and hard-limit
// events arriving together share one local credential read, never a usage poll.
const eventReads = new Map<string, Promise<void>>()
export function refreshClaudeEventLogin(accountId?: string): Promise<void> {
  const key = accountUsageKey('claude-code', accountId)
  const pending = eventReads.get(key)
  if (pending) return pending
  const read = useAgentAccountsStore.getState().refreshStatus('claude-code', accountId, false)
    .then(() => { eventReads.delete(key) })
  eventReads.set(key, read)
  return read
}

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
  refreshStatus: (agentId: AgentAccount['agentId'], accountId?: string, liveUsage?: boolean, current?: () => boolean) => Promise<AccountStatus | undefined>
  isRefreshing: () => boolean
  checkingStatus: (key: string) => boolean
  watchLogin: (agentId: AgentAccount['agentId'], accountId?: string) => void
}
function observedAt(sample: AccountUsage | undefined, window: 'fiveHour' | 'sevenDay'): number | undefined {
  return sample?.[window] ? sample[window].sampledAt ?? sample.at : undefined
}

function sameNames(a: DefaultAccountNames, b: DefaultAccountNames): boolean {
  return a['claude-code'] === b['claude-code'] && a.codex === b.codex
}
function sameAccounts(previous: AgentAccount[], next: AgentAccount[]): boolean {
  return previous.length === next.length && previous.every((account, index) => {
    const other = next[index]
    return account.id === other.id && account.agentId === other.agentId &&
      account.name === other.name && account.configDir === other.configDir && account.aliasesDefault === other.aliasesDefault
  })
}

export const useAgentAccountsStore = create<AccountsState>((set, get) => {
  let inFlight: Promise<void> | null = null
  let initialized = false
  let revision = 0
  const refreshAfterMutation = async (): Promise<void> => {
    // A read started before the write may return stale metadata. Finish it,
    // then explicitly read again rather than joining that earlier request.
    if (inFlight) await inFlight
    await get().refresh()
  }
  const reads = new Map<string, symbol>()
  const watches = new Map<string, ReturnType<typeof setTimeout>>()
  const discard = (account: AgentAccount, statuses: Record<string, AccountStatus>): void => {
    const key = accountUsageKey(account.agentId, account.id)
    reads.delete(key)
    clearTimeout(watches.get(key))
    watches.delete(key)
    delete statuses[key]
    useAccountUsageStore.getState().forget(key)
  }
  return {
    accounts: [], error: null, statuses: {}, defaultNames: {},
    isRefreshing: () => !initialized && inFlight !== null,
    checkingStatus: key => reads.has(key),
    refreshStatus: async (agentId, accountId, liveUsage = false, current = () => true) => {
      const key = accountUsageKey(agentId, accountId)
      const before = useAccountUsageStore.getState().byAccount[key]
      const read = Symbol()
      reads.set(key, read)
      try {
        const status = await getAccountStatus(agentId, accountId, liveUsage)
        if (!status || !current() || reads.get(key) !== read) return undefined
        const usage = useAccountUsageStore.getState()
        const previous = get().statuses[key]
        const oldIdentity = previous?.identity ?? usage.byAccount[key]?.identity
        const changed = oldIdentity && status.identity && oldIdentity !== status.identity
        if (changed || status.state !== 'connected') usage.forget(key)
        // A pane update overtakes only the windows it actually reported.
        // A copied, retained window keeps its original observation time.
        if (status.state === 'connected' && status.usage) {
          const latest = usage.byAccount[key]
          const untouched = (name: 'fiveHour' | 'sevenDay') =>
            changed || observedAt(before, name) === observedAt(latest, name)
          usage.apply(agentId, accountId, {
            at: status.usage.at, identity: status.identity, source: agentId === 'codex' ? 'codex' : 'provider',
            fiveHour: untouched('fiveHour') ? status.usage.fiveHour : undefined,
            sevenDay: untouched('sevenDay') ? status.usage.sevenDay : undefined
          })
        }
        // Never expose a second, possibly rejected copy of the usage value.
        set(s => ({ statuses: { ...s.statuses, [key]: { ...status, usage: undefined } } }))
        return status
      } catch {
        if (reads.get(key) === read && current()) {
          const statuses = { ...get().statuses }
          delete statuses[key]
          set({ statuses })
        }
        return undefined
      } finally {
        if (reads.get(key) === read) reads.delete(key)
      }
    },
    watchLogin: (agentId, accountId) => {
      const key = accountUsageKey(agentId, accountId)
      clearTimeout(watches.get(key))
      let initial: AccountStatus | undefined = get().statuses[key]
      const deadline = Date.now() + LOGIN_WATCH_MS
      const tick = (): void => {
        // A profile removed mid-login has nothing left to watch.
        if (accountId && !get().accounts.some(a => a.id === accountId)) { watches.delete(key); return }
        void get().refreshStatus(agentId, accountId).then(status => {
          // An already-connected first read is a baseline. Continue
          // watching for a rewrite if the wizard opened before a check.
          initial ??= status
          const connected = status?.state === 'connected' && (initial?.state !== 'connected' ||
            status.identity !== initial.identity || status.revision !== initial.revision)
          if (connected || Date.now() > deadline) { watches.delete(key); return }
          watches.set(key, setTimeout(tick, LOGIN_POLL_MS))
        })
      }
      watches.set(key, setTimeout(tick, LOGIN_POLL_MS))
    },
    refresh: () => {
      if (inFlight) return inFlight
      const started = revision
      const request = Promise.all([
        listAgentAccounts(),
        // A broken names file must not hide the profiles; keep the last labels.
        getDefaultAccountNames().catch(() => get().defaultNames)
      ]).then(([accounts, names]) => {
        if (revision !== started) return
        initialized = true
        const current = get()
        const unchanged = sameAccounts(current.accounts, accounts)
        const namesUnchanged = sameNames(current.defaultNames, names)
        if (!unchanged || !namesUnchanged || current.error !== null) {
          const statuses = { ...current.statuses }
          for (const old of current.accounts) {
            if (accounts.some(a => a.id === old.id && a.agentId === old.agentId && a.configDir === old.configDir)) continue
            discard(old, statuses)
          }
          set({ statuses, accounts: unchanged ? current.accounts : accounts, defaultNames: namesUnchanged ? current.defaultNames : names, error: null })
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
    remove: async id => {
      await deleteAgentAccount(id)
      revision++
      const { accounts, statuses: prior } = get()
      const statuses = { ...prior }
      const account = accounts.find(a => a.id === id)
      if (account) {
        discard(account, statuses)
        set({ accounts: accounts.filter(a => a.id !== id), statuses })
      }
      await refreshAfterMutation()
    },
    renameDefault: async (agentId, name) => { await setDefaultAccountName(agentId, name); await refreshAfterMutation() }
  }
})
