/**
 * Pool usage poll timing (SWA-123, user decision 2026-12-17). Claude Code
 * keeps no usage on disk and the user may run their own status line, so every
 * pooled Claude profile's usage is fetched on a timer (Rust asks the endpoint
 * Claude Code itself uses). Pure rules; `store/account-pool-store.ts` runs them.
 */
import type { AccountUsage } from './account-usage'

export const POLL_BASE_MS = 5 * 60_000
/** Near the pool threshold the wrap-up and switch need a fresher number. */
export const POLL_NEAR_MS = 90_000
export const POLL_MAX_BACKOFF_MS = 30 * 60_000
/** Within this many points of the threshold counts as near. */
export const NEAR_MARGIN = 15

/**
 * Delay until the next poll of one account. `failures` = consecutive failed
 * polls (doubling backoff from the base, capped); `threshold` = the lowest
 * threshold of the pools the account sits in.
 */
export function nextPollDelay(usage: AccountUsage | undefined, threshold: number, failures: number): number {
  if (failures > 0) return Math.min(POLL_MAX_BACKOFF_MS, POLL_BASE_MS * 2 ** Math.min(failures - 1, 8))
  const peak = Math.max(usage?.fiveHour?.pct ?? 0, usage?.sevenDay?.pct ?? 0)
  return peak >= threshold - NEAR_MARGIN ? POLL_NEAR_MS : POLL_BASE_MS
}

/** Pooled Claude members (`null` = default profile) with their lowest threshold. */
export function pooledClaudeMembers(pools: { provider: string; members: (string | null)[]; threshold: number }[]): Map<string | null, number> {
  const out = new Map<string | null, number>()
  for (const pool of pools) {
    if (pool.provider !== 'claude-code') continue
    for (const member of pool.members) out.set(member, Math.min(out.get(member) ?? 100, pool.threshold))
  }
  return out
}
