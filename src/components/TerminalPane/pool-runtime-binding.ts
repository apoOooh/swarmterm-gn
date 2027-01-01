import { memberAvailability } from '@/lib/account-pool'
import { accountUsageKey } from '@/lib/account-usage'
import { afterLastHorizontalRule, claudeRetryFooter } from '@/lib/agent-state/regions'
import type { LeafNode } from '@/lib/layout-tree'
import type { MemberId, PoolRotation } from '@/lib/pool-rotation'
import { UNKNOWN_RECHECK_MS } from '@/lib/pool-wait'
import { getRemoteInput, getTerminalAccountId, getTerminalAgentId, getTerminalSpawnId, getTerminalStatus, readScreenText } from '@/lib/terminal-registry'
import { currentMemberLookup, useAccountPoolStore } from '@/store/account-pool-store'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import type { AccountPool } from '@/tauri/accounts'

/** A missing pool means deletion only after a successful inventory read. */
export function poolInventoryReady(): boolean {
  const { loaded, error } = useAccountPoolStore.getState()
  const accounts = useAgentAccountsStore.getState()
  return loaded && error === null && accounts.error === null && !accounts.isRefreshing?.()
}

export function poolById(poolId: string): AccountPool | undefined {
  return poolInventoryReady() ? useAccountPoolStore.getState().pools.find((p) => p.id === poolId) : undefined
}

/** During respawn the registry may already point at the new account while
 *  the old process id is still visible. Only a running binding is usable. */
export function livePoolProcess(leaf: LeafNode, spawnId: string | undefined): boolean {
  const id = leaf.terminalId
  return !!spawnId && leaf.agentId === 'claude-code' && getTerminalStatus(id).kind === 'running' &&
    getTerminalSpawnId(id) === spawnId && getTerminalAgentId(id) === leaf.agentId &&
    getTerminalAccountId(id) === leaf.accountId
}

export function suppressionEnd(r: PoolRotation, member: MemberId, now: number): number {
  const pool = poolById(r.poolId)
  if (pool) {
    const input = currentMemberLookup(pool)(member)
    if (input) return memberAvailability(input, pool, now).until ?? now + UNKNOWN_RECHECK_MS
  }
  return now + UNKNOWN_RECHECK_MS
}

export function memberIdentity(member: MemberId): string | undefined {
  const key = accountUsageKey('claude-code', member ?? undefined)
  return useAgentAccountsStore.getState().statuses[key]?.identity
}

/** Rechecked before each pending continue paste and Enter. A sibling pane
 *  can hit a new block while this pane is waiting at a draft or dialog. */
export function canContinue(poolId: string, member: MemberId, identity?: string): boolean {
  const pool = poolById(poolId)
  if (!pool?.members.includes(member) || (identity && identity !== memberIdentity(member))) return false
  const input = currentMemberLookup(pool)(member)
  return !!input && memberAvailability(input, pool, Date.now()).state !== 'unavailable'
}

/** Match only Claude's live ruled composer and its exact retry footer. */
export function nativeRetry(id: string): boolean {
  const input = getRemoteInput(id)
  return !!input?.composer && !input.menu &&
    (input.retry === true || claudeRetryFooter(afterLastHorizontalRule(readScreenText(id, true)).split('\n')))
}
