/**
 * Pool usage poll timing (SWA-123, user decisions 2026-12-17). A running
 * Claude pane reports its account's usage itself through Swarmterm's Claude
 * Code mod (`resources/claude-mod`, `src-tauri/src/claude_mod.rs`), so only
 * pooled Claude profiles WITHOUT a running pane are fetched on a timer (Rust
 * asks the endpoint Claude Code itself uses). Pure rules;
 * `store/account-pool-store.ts` runs them.
 */

export const POLL_BASE_MS = 5 * 60_000
export const POLL_MAX_BACKOFF_MS = 30 * 60_000

/**
 * Delay until the next poll of one account. `failures` = consecutive failed
 * polls (doubling backoff from the base, capped).
 */
export function nextPollDelay(failures: number): number {
  if (failures > 0) return Math.min(POLL_MAX_BACKOFF_MS, POLL_BASE_MS * 2 ** Math.min(failures - 1, 8))
  return POLL_BASE_MS
}

/** Pooled Claude members to poll: those with no running Claude pane (`null` = default profile). */
export function membersToPoll(members: Iterable<string | null>, running: ReadonlySet<string | null>): (string | null)[] {
  return [...members].filter(member => !running.has(member))
}

/** Pooled Claude members (`null` = default profile), each once. */
export function pooledClaudeMembers(pools: { provider: string; members: (string | null)[] }[]): Set<string | null> {
  const out = new Set<string | null>()
  for (const pool of pools) {
    if (pool.provider !== 'claude-code') continue
    for (const member of pool.members) out.add(member)
  }
  return out
}

/** Accounts (`null` = default profile) of the Claude Code panes in these layouts. */
export function runningClaudeAccounts(leaves: Iterable<{ agentId?: string; accountId?: string }>): Set<string | null> {
  const out = new Set<string | null>()
  for (const leaf of leaves) if (leaf.agentId === 'claude-code') out.add(leaf.accountId ?? null)
  return out
}
