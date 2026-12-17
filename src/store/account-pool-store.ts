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
  refresh: () => Promise<void>
  save: (pool: SaveAccountPool) => Promise<AccountPool>
  remove: (id: string) => Promise<void>
  /** `accountId` null/undefined = default profile; no `until` clears it. */
  setBlock: (accountId: string | null | undefined, until?: number) => Promise<void>
  /** Login state is only read on demand; fetch the members never checked
   *  before a pick, so they are not ranked `unknown` for no reason. */
  refreshPoolStatuses: (poolId: string) => Promise<void>
}

export const useAccountPoolStore = create<AccountPoolState>((set, get) => {
  let inFlight: Promise<void> | null = null
  const reread = async (): Promise<void> => {
    // A read started before the write may return the old file.
    if (inFlight) await inFlight
    await get().refresh()
  }
  return {
    pools: [], blocks: {}, error: null,
    refresh: () => {
      if (inFlight) return inFlight
      const request = listAccountPools().then(file => {
        set({ pools: file.pools, blocks: file.blocks, error: null })
        // Splits pick synchronously, so read the members' login state now
        // (local files only) rather than rank them `unknown` later.
        for (const pool of file.pools) void get().refreshPoolStatuses(pool.id)
      }).catch(error => {
        set({ error: String(error) })
      }).finally(() => {
        if (inFlight === request) inFlight = null
      })
      inFlight = request
      return request
    },
    save: async pool => { const saved = await saveAccountPool(pool); await reread(); return saved },
    remove: async id => { await deleteAccountPool(id); await reread() },
    setBlock: async (accountId, until) => { await setAccountBlock(accountId ?? undefined, until); await reread() },
    refreshPoolStatuses: async poolId => {
      const pool = get().pools.find(p => p.id === poolId)
      if (!pool) return
      const accounts = useAgentAccountsStore.getState()
      await Promise.all(pool.members.map(member => {
        const id = member ?? undefined
        if (accounts.statuses[accountUsageKey(pool.provider, id)]) return undefined
        return accounts.refreshStatus(pool.provider, id)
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
  const pool = useAccountPoolStore.getState().pools.find(p => p.id === poolId)
  if (!pool) return undefined
  const start = poolStartAccount(pool, currentMemberLookup(pool), nowMs)
  return start && { accountId: start.account ?? undefined }
}

// A deleted profile also leaves every pool in Rust; reread so the mirror
// does not keep showing it.
useAgentAccountsStore.subscribe((state, prev) => {
  if (prev.accounts.some(a => !state.accounts.some(b => b.id === a.id))) void useAccountPoolStore.getState().refresh()
})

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
    const members = new Set(membersToPoll(
      pooledClaudeMembers(useAccountPoolStore.getState().pools),
      runningAccounts(),
      member => usage[accountUsageKey('claude-code', member ?? undefined)]?.at,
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
      void useAgentAccountsStore.getState().refreshStatus('claude-code', id, true).then(status => {
        // Logged out or connected without usage is no poll failure.
        entry.failures = status ? 0 : entry.failures + 1
      }).finally(() => {
        entry.at = Date.now() + nextPollDelay(entry.failures)
        entry.busy = false
      })
    }
  }
  tick()
  const timer = setInterval(tick, POLL_TICK_MS)
  const unsubscribe = useAccountPoolStore.subscribe((state, prev) => { if (state.pools !== prev.pools) tick() })
  return () => { clearInterval(timer); unsubscribe() }
}
