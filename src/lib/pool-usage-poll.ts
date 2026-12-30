/**
 * Pool usage poll timing (SWA-123, user decisions 2026-12-17). A running
 * Claude pane reports its account's usage itself through Swarmterm's Claude
 * Code mod (`resources/claude-mod`, `src-tauri/src/claude_mod.rs`), so pooled
 * Claude profiles WITHOUT a running pane are fetched on a timer (Rust asks the
 * endpoint Claude Code itself uses), and so is a member whose panes cannot
 * report (Claude Code < 2.1.350, mod not loaded, or the pane is idle): its
 * newest sample is older than `STALE_SAMPLE_MS`. An idle pane with the mod
 * reports nothing (no rate-limit movement), so its account is polled too
 * once its sample is that old: refreshing a stale idle sample is wanted.
 * Pure rules;
 * `store/account-pool-store.ts` runs them.
 */

export const POLL_BASE_MS = 5 * 60_000
export const POLL_MAX_BACKOFF_MS = 30 * 60_000
/** A running member whose newest usage sample is older than this is polled too. */
export const STALE_SAMPLE_MS = 10 * 60_000

/**
 * Delay until the next poll of one account. `failures` = consecutive failed
 * polls (doubling backoff from the base, capped).
 */
export function nextPollDelay(failures: number): number {
  if (failures > 0) return Math.min(POLL_MAX_BACKOFF_MS, POLL_BASE_MS * 2 ** Math.min(failures - 1, 8))
  return POLL_BASE_MS
}

/**
 * Pooled Claude members to poll (`null` = default profile): those with no
 * running Claude pane, and those whose newest sample (`sampleAt`, ms; absent
 * = none) is older than `STALE_SAMPLE_MS` although a pane runs on them.
 */
export function membersToPoll(
  members: Iterable<string | null>,
  running: ReadonlySet<string | null>,
  sampleAt: (member: string | null) => number | undefined,
  nowMs: number
): (string | null)[] {
  return [...members].filter(member => {
    if (!running.has(member)) return true
    const at = sampleAt(member)
    return at === undefined || !Number.isFinite(at) || at > nowMs || nowMs - at > STALE_SAMPLE_MS
  })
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
