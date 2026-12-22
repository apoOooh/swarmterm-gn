/**
 * Performs one subscription switch (SWA-110): copy the session into the
 * target profile, then rebind the pane, which respawns it resuming that
 * session. Used for an immediate switch and for every queued one, so both
 * paths share the same checks. Clock, stores and IPC come in as `deps` so
 * the order of checks is testable without a pty.
 *
 * Checks run twice: before the copy, and again after it, right before the
 * rebind. The copy is awaited, and meanwhile the user may have sent a new
 * prompt (the copy would then lack that turn: stay queued, the next attempt
 * copies again — `share::transfer` only overwrites an older target), closed
 * the pane or changed its agent (drop).
 */
import {
  invalidates,
  LIMITED_HOLD_MAX_MS,
  switchHold,
  type DropReason,
  type PaneFacts,
  type PendingSwitch,
  type TransferProfiles,
  type SwitchHold,
  type SwitchSnapshot,
  waiveHolds
} from '@/lib/account-switch'

export interface SwitchDeps {
  now: () => number
  pane: (terminalId: string) => (PaneFacts & { leafId: string }) | undefined
  snapshot: (terminalId: string) => SwitchSnapshot
  /** Is `p` still the switch queued for its pane? A pick during the copy
   *  cancels or replaces it, and then this attempt must not apply. */
  current: (p: PendingSwitch) => boolean
  transfer: (agentId: string, sessionId: string, from: string | undefined, to: string | undefined, approved?: TransferProfiles) => Promise<boolean>
  /** Rebind the pane to `p.to`; `carried` = the session exists there now. */
  apply: (p: PendingSwitch, carried: boolean) => void
  /** SWA-114: is a pool switch's target still usable? Asked in both gates,
   *  so a target that hit its limit during the copy is never applied.
   *  Absent = always (user picks are never second-guessed). */
  targetOk?: (p: PendingSwitch) => boolean
  /** Pool switch off an account that hit its hard limit or is blocked
   *  (`waiveHolds`). Absent = never. */
  limited?: (p: PendingSwitch) => boolean
  /** The limited bound released a hold this check (`hold` = what the raw
   *  snapshot would still have held on). Called only then, so it is cheap. */
  boundWaived?: (p: PendingSwitch, hold: SwitchHold) => void
}

export type SwitchOutcome =
  | { kind: 'switched' }
  | { kind: 'held'; hold: SwitchHold }
  | { kind: 'dropped'; reason: DropReason }
  | { kind: 'failed'; error: string }
  /** Cancelled or replaced while this attempt ran; nothing was applied. */
  | { kind: 'stale' }

function gate(p: PendingSwitch, deps: SwitchDeps): SwitchOutcome | null {
  if (!deps.current(p)) return { kind: 'stale' }
  const reason = invalidates(p, deps.pane(p.terminalId))
  if (reason !== null) return { kind: 'dropped', reason }
  if (p.remote && !p.remote.authorized()) return { kind: 'dropped', reason: 'target-unavailable' }
  if (p.source === 'pool' && deps.targetOk !== undefined && !deps.targetOk(p)) return { kind: 'dropped', reason: 'target-unavailable' }
  const now = deps.now()
  const limited = p.source === 'pool' && deps.limited !== undefined && deps.limited(p)
  const snapshot = deps.snapshot(p.terminalId)
  // Consent to one specific loss never overrides typing, a new turn,
  // another hold or the requirement that the pane is mounted.
  const allowed = p.source === 'user' && p.remote?.allowHold
  const raw = allowed === 'subagents' ? { ...snapshot, subagents: 0 }
    : allowed === 'draft' ? { ...snapshot, draft: false } : snapshot
  const waitedMs = now - p.queuedAt
  const hold = switchHold(waiveHolds(raw, { force: p.force === true, limited, waitedMs }), now)
  if (limited && waitedMs >= LIMITED_HOLD_MAX_MS && deps.boundWaived !== undefined) {
    // Did the bound change the verdict? Compare with the waiver minus the bound.
    // The callback names the released hold; another (a draft) may still hold.
    const inBound = switchHold(waiveHolds(raw, { force: p.force === true, limited, waitedMs: 0 }), now)
    if (inBound !== null && inBound !== hold) deps.boundWaived(p, inBound)
  }
  return hold === null ? null : { kind: 'held', hold }
}

export async function runSwitch(p: PendingSwitch, deps: SwitchDeps): Promise<SwitchOutcome> {
  const before = gate(p, deps)
  if (before !== null) return before
  let carried: boolean
  try {
    carried = p.remote
      ? await deps.transfer(p.agentId, p.sessionId, p.from, p.to, p.remote.profiles)
      : await deps.transfer(p.agentId, p.sessionId, p.from, p.to)
  } catch (error) {
    return { kind: 'failed', error: String(error) }
  }
  const after = gate(p, deps)
  if (after !== null) return after
  if (p.remote && !carried) return { kind: 'failed', error: 'Conversation unavailable. The pane was left unchanged.' }
  deps.apply(p, carried)
  return { kind: 'switched' }
}
