import { create } from 'zustand'
import { deleteAccountPool, listAccountPools, saveAccountPool, setAccountBlock, type AccountPool, type SaveAccountPool } from '@/tauri/accounts'
import { poolMemberLookup, poolStartAccount, type MemberLookup } from '@/lib/account-pool'
import { accountUsageKey } from '@/lib/account-usage'
import { membersToPoll, nextPollDelay, pooledClaudeMembers } from '@/lib/pool-usage-poll'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { useAccountUsageStore } from '@/store/account-usage-store'

/**
 * Account pools and the shared per-account blocks (SWA-112). Rust owns the
 * file (`account_pools.rs`, same lock as the profiles); this store mirrors
 * it and rereads after every write, like `agent-accounts-store`. Blocks are
 * per ACCOUNT, so every pool and pane sees the same one.
 */
interface AccountPoolState {
  pools: AccountPool[]
  blocks: Record<string, number>
  error: string | null
  loaded: boolean
  refresh: () => Promise<void>
  save: (pool: SaveAccountPool) => Promise<AccountPool>
  remove: (id: string) => Promise<void>
  /** `accountId` null/undefined = default profile; no `until` clears it. */
  setBlock: (accountId: string | null | undefined, until?: number, expectedIdentity?: string) => Promise<void>
  /** Login state is only read on demand; fetch the members never checked
   *  before a pick, so they are not ranked `unknown` for no reason. */
  refreshPoolStatuses: (poolId: string, force?: boolean) => Promise<void>
}

export const useAccountPoolStore = create<AccountPoolState>((set, get) => {
  let inFlight: Promise<void> | null = null
  let revision = 0
  const reread = async (): Promise<void> => {
    // A read started before the write may return the old file.
    if (inFlight) await inFlight
    await get().refresh()
    if (get().error !== null) throw new Error(get().error!)
  }
  // Keep a reservation visible while older list reads drain. Native
  // writes also take the maximum under the file lock.
  const reservations = new Map<string, number>()
  const writes = new Map<string, Promise<void>>()
  const loginChecks = new Map<string, Promise<void>>()
  // Block keys name folders. A login change invalidates both the old
  // optimistic maximum and any list read that could put it back. Clear
  // synchronously before a new login's first hard limit compares resets.
  useAgentAccountsStore.subscribe((state, prev) => {
    const changed = Object.entries(state.statuses).filter(([key, status]) =>
      key.startsWith('claude-code:') && status.identity && prev.statuses[key]?.identity &&
      status.identity !== prev.statuses[key]?.identity)
    if (changed.length) {
      revision++
      inFlight = null
      const blocks = { ...get().blocks }
      for (const [key] of changed) {
        const id = key.slice('claude-code:'.length)
        reservations.delete(id)
        delete blocks[id]
      }
      set({ blocks })
    }
    // A deleted profile also leaves every pool in Rust.
    if (changed.length || prev.accounts.some(a => !state.accounts.some(b => b.id === a.id))) void get().refresh()
  })
  return {
    pools: [], blocks: {}, error: null, loaded: false,
    refresh: () => {
      if (inFlight) return inFlight
      const started = revision
      const request = listAccountPools().then(file => {
        if (started !== revision) return
        const blocks = { ...file.blocks }
        for (const [key, until] of reservations) blocks[key] = Math.max(blocks[key] ?? 0, until)
        set({ pools: file.pools, blocks, error: null, loaded: true })
        // Splits pick synchronously, so read the members' login state now
        // (local files only) rather than rank them `unknown` later.
        for (const pool of file.pools) void get().refreshPoolStatuses(pool.id)
      }).catch(error => {
        if (started === revision) set({ error: String(error), loaded: false })
      }).finally(() => {
        if (inFlight === request) inFlight = null
      })
      inFlight = request
      return request
    },
    save: async pool => {
      const saved = await saveAccountPool(pool)
      revision++
      set(s => ({ pools: s.pools.map(p => p.id === saved.id ? saved : p) }))
      await reread()
      return saved
    },
    remove: async id => {
      await deleteAccountPool(id, get().pools.find(p => p.id === id))
      revision++
      set(s => ({ pools: s.pools.filter(p => p.id !== id) }))
      await reread()
    },
    setBlock: (accountId, until, expectedIdentity) => {
      const key = accountId ?? ''
      const current = useAgentAccountsStore.getState().statuses[accountUsageKey('claude-code', accountId ?? undefined)]?.identity
      if (current && expectedIdentity && current !== expectedIdentity) return Promise.reject(new Error('Account login changed'))
      if (until !== undefined) {
        const max = Math.max(get().blocks[key] ?? 0, until)
        reservations.set(key, max)
        set(s => ({ blocks: { ...s.blocks, [key]: max } }))
      }
      const write = async (): Promise<void> => {
        try {
          await setAccountBlock(accountId ?? undefined, until, expectedIdentity ?? current)
        } finally {
          // A login change can reject a queued update. Reconcile even on
          // failure so a provisional hold never sticks to the new account.
          revision++
          if (writes.get(key) === request) reservations.delete(key)
          await reread()
        }
      }
      const request: Promise<void> = (writes.get(key) ?? Promise.resolve()).then(write, write).finally(() => {
        if (writes.get(key) === request) {
          writes.delete(key)
          reservations.delete(key)
        }
      })
      writes.set(key, request)
      return request
    },
    refreshPoolStatuses: async (poolId, force = false) => {
      if (!get().loaded) return
      const pool = get().pools.find(p => p.id === poolId)
      if (!pool) return
      const accounts = useAgentAccountsStore.getState()
      await Promise.all(pool.members.map(member => {
        const id = member ?? undefined
        const key = accountUsageKey(pool.provider, id)
        if (!force && (accounts.statuses[key] || accounts.checkingStatus(key))) return undefined
        if (!force) return accounts.refreshStatus(pool.provider, id).then(() => {})
        const active = loginChecks.get(key)
        if (active) return active
        const check = accounts.refreshStatus(pool.provider, id).then(status => {
          if (!status) throw new Error('Could not verify account login status')
        }).finally(() => loginChecks.delete(key))
        loginChecks.set(key, check)
        return check
      }))
    }
  }
})

/** Member lookup over the current state of the three shared stores. */
export function currentMemberLookup(pool: AccountPool): MemberLookup {
  const { accounts, statuses } = useAgentAccountsStore.getState()
  return poolMemberLookup(pool.provider, accounts, statuses, useAccountUsageStore.getState().byAccount, useAccountPoolStore.getState().blocks)
}

/**
 * Account a new pane of `poolId` starts on (`accountId` undefined = default
 * profile); `undefined` when the pool is unknown or has no existing member,
 * so the caller falls back to a plain, unpooled pane.
 */
export function pickPoolStart(poolId: string, nowMs = Date.now()): { accountId?: string } | undefined {
  const accounts = useAgentAccountsStore.getState()
  if (!useAccountPoolStore.getState().loaded || accounts.error !== null || accounts.isRefreshing()) return undefined
  const pool = useAccountPoolStore.getState().pools.find(p => p.id === poolId)
  if (!pool) return undefined
  const start = poolStartAccount(pool, currentMemberLookup(pool), nowMs)
  return start && { accountId: start.account ?? undefined }
}

const POLL_TICK_MS = 30_000

/**
 * Keeps the usage of pooled Claude profiles fresh (SWA-123): members WITHOUT
 * a running Claude pane, and members whose panes do not report (newest
 * sample older than `STALE_SAMPLE_MS`, e.g. Claude Code < 2.1.350); a running
 * pane otherwise reports its own through Swarmterm's Claude Code mod.
 * `runningAccounts` names the accounts of the open Claude panes (passed in:
 * the app store imports this one). Each member polls every `POLL_BASE_MS`.
 * Connected without usage (expired token, endpoint gave nothing) is "no
 * data", not a failure: usage stays as it was and the normal interval holds.
 * Only a failed status call backs off. A locked build lists no pools, so it
 * polls nothing (and the app does not start this then). Returns the stop
 * function.
 */
export function startPoolUsagePoll(runningAccounts: () => ReadonlySet<string | null>): () => void {
  const due = new Map<string | null, { at: number; failures: number; busy: boolean }>()
  const tick = (): void => {
    const now = Date.now()
    const usage = useAccountUsageStore.getState().byAccount
    const pools = useAccountPoolStore.getState()
    const members = new Set(membersToPoll(
      pooledClaudeMembers(pools.loaded ? pools.pools : []),
      runningAccounts(),
      member => {
        const sample = usage[accountUsageKey('claude-code', member ?? undefined)]
        return sample?.source === 'provider' ? undefined : sample?.at
      },
      now
    ))
    // A member that got a reporting pane drops its schedule (once its fetch
    // in flight settled); when the pane closes or stops reporting it polls
    // at the next tick.
    for (const key of due.keys()) if (!members.has(key) && !due.get(key)?.busy) due.delete(key)
    for (const member of members) {
      const entry = due.get(member) ?? { at: 0, failures: 0, busy: false }
      due.set(member, entry)
      if (entry.busy || entry.at > now) continue
      entry.busy = true
      const id = member ?? undefined
      let retryAfter = 0
      const current = (): boolean => {
        const state = useAccountPoolStore.getState()
        return state.loaded && state.pools.some(p => p.provider === 'claude-code' && p.members.includes(member))
      }
      void useAgentAccountsStore.getState().refreshStatus('claude-code', id, true, current).then(status => {
        retryAfter = status?.retryAfterMs ?? 0
        // Logged out or connected without usage is no poll failure.
        entry.failures = status ? 0 : entry.failures + 1
      }).finally(() => {
        entry.at = Date.now() + Math.max(retryAfter, nextPollDelay(entry.failures))
        entry.busy = false
      })
    }
  }
  tick()
  const timer = setInterval(tick, POLL_TICK_MS)
  const unsubscribe = useAccountPoolStore.subscribe((state, prev) => { if (state.pools !== prev.pools || state.loaded !== prev.loaded) tick() })
  return () => { clearInterval(timer); unsubscribe() }
}
