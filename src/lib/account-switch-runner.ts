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
  type SourceDrop,
  type PaneFacts,
  type PendingSwitch,
  type TransferProfiles,
  type TransferGuard,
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
  bindingValid?: (p: PendingSwitch) => boolean
  /** Detect a whole intervening turn even when both endpoint snapshots are idle. */
  revision?: (terminalId: string) => number | string | undefined
  /** Live commands and helpers in a Claude pool pane. Empty means clear,
   *  null means the native check could not verify this generation. */
  background?: (p: PendingSwitch) => Promise<string | null>
  transfer: (agentId: string, sessionId: string, from: string | undefined, to: string | undefined, approved?: TransferProfiles, cwd?: string, guard?: TransferGuard) => Promise<boolean>
  /** No transcript was found: does the session provably have no turn yet? Then
   *  there is nothing to carry and the pane may start fresh. Absent = never. */
  unused?: (p: PendingSwitch) => boolean
  /** Rebind the pane to `p.to`; `carried` = the session exists there now. */
  apply: (p: PendingSwitch, carried: boolean) => void
  /** SWA-114: is a pool switch's target still usable? Asked in both gates,
   *  so a target that hit its limit during the copy is never applied.
   *  Absent = always (user picks are never second-guessed). */
  targetOk?: (p: PendingSwitch) => boolean | SourceDrop
  /** Pool switch off an account that hit its hard limit or is blocked
   *  (`waiveHolds`). Absent = never. */
  limited?: (p: PendingSwitch) => boolean
  /** Authenticated cutoff of this exact fixed pane, never a sibling's block. */
  interrupted?: (p: PendingSwitch) => boolean
  /** The limited bound released a hold this check (`hold` = what the raw
   *  snapshot would still have held on). Called only then, so it is cheap. */
  boundWaived?: (p: PendingSwitch, hold: SwitchHold) => void
}

export type SwitchOutcome =
  /** `fresh`: there was no conversation yet, the pane started a new one. */
  | { kind: 'switched'; fresh?: true }
  | { kind: 'held'; hold: SwitchHold; backgroundRevision?: string }
  | { kind: 'dropped'; reason: DropReason }
  | { kind: 'failed'; error: string }
  /** Cancelled or replaced while this attempt ran; nothing was applied. */
  | { kind: 'stale' }

function needsProbe(p: PendingSwitch, deps: SwitchDeps) {
  return p.source === 'pool' || p.joinPoolId !== undefined || !!p.backgroundRequired ||
    !!p.backgroundRevision || !!deps.interrupted?.(p)
}

function gate(p: PendingSwitch, deps: SwitchDeps): SwitchOutcome | null {
  if (!deps.current(p)) return { kind: 'stale' }
  const reason = invalidates(p, deps.pane(p.terminalId))
  if (reason !== null) return { kind: 'dropped', reason }
  if (deps.bindingValid && !deps.bindingValid(p)) return { kind: 'dropped', reason: 'target-unavailable' }
  if (p.remote && !p.remote.authorized()) return { kind: 'dropped', reason: 'remote-authorization-lost' }
  if ((p.source === 'pool' || p.joinPoolId !== undefined) && deps.targetOk !== undefined) {
    const result = deps.targetOk(p)
    if (result !== true) return { kind: 'dropped', reason: result || 'target-unavailable' }
  }
  const now = deps.now()
  const limited = p.source === 'pool' && deps.limited !== undefined && deps.limited(p)
  const snapshot = deps.snapshot(p.terminalId)
  if ((p.source === 'pool' || p.joinPoolId !== undefined) &&
      (snapshot.agentState === undefined || snapshot.agentState === 'unknown')) return { kind: 'held', hold: 'settling' }
  // Consent to one specific loss never overrides typing, a new turn,
  // another hold or the requirement that the pane is mounted.
  const allowed = p.source === 'user' && p.remote?.allowHold
  // Pool probes include the hook balance alongside live evidence.
  const raw = needsProbe(p, deps) && deps.background ? { ...snapshot, subagents: 0 } : snapshot
  // Claude can keep the detector busy while its retry timer is running.
  // Recheck the live empty field and native work on every pass, including
  // right before publishing. Never send Esc to the old process.
  if (raw !== snapshot && deps.interrupted?.(p) &&
      raw.retry && raw.liveComposer && !raw.dialog && !raw.draft &&
      (raw.agentState === 'working' || raw.agentState === 'blocked')) {
    raw.agentState = 'idle'
    raw.agentSinceMs = 0
  }
  const approved = allowed === 'subagents' ? { ...raw, subagents: 0 }
    : allowed === 'draft' ? { ...raw, draft: false } : raw
  const waitedMs = now - p.queuedAt
  const force = p.force?.valid() ? p.force.hold : undefined
  const hold = switchHold(waiveHolds(approved, { force, limited, waitedMs }), now)
  if (limited && waitedMs >= LIMITED_HOLD_MAX_MS && deps.boundWaived !== undefined) {
    // Did the bound change the verdict? Compare with the waiver minus the bound.
    // The callback names the released hold; another (a draft) may still hold.
    const inBound = switchHold(waiveHolds(approved, { force, limited, waitedMs: 0 }), now)
    if (inBound !== null && inBound !== hold) deps.boundWaived(p, inBound)
  }
  return hold === null ? null : { kind: 'held', hold }
}

export async function runSwitch(p: PendingSwitch, deps: SwitchDeps): Promise<SwitchOutcome> {
  const before = gate(p, deps)
  if (before !== null) return before
  const revision = deps.revision?.(p.terminalId)
  const interrupted = deps.interrupted?.(p)
  let revoked: SwitchOutcome | undefined
  const canCommit = (): boolean => {
    revoked = gate(p, deps) ?? (deps.revision?.(p.terminalId) !== revision || deps.interrupted?.(p) !== interrupted
      ? { kind: 'held', hold: 'settling' } : undefined)
    return !revoked
  }
  const probe = needsProbe(p, deps) ? deps.background : undefined
  const checkBackground = probe && (async () => {
    let active: string | null
    try { active = await probe(p) } catch { active = null }
    if (!canCommit()) return false
    if (active === null) revoked = { kind: 'held', hold: 'background-unknown' }
    else if (active && !(p.backgroundRevision === active && p.backgroundApproval?.())) {
      revoked = { kind: 'held', hold: 'background', backgroundRevision: active }
    }
    return !revoked
  })
  if (checkBackground && !await checkBackground()) return revoked!
  let carried: boolean
  try {
    carried = await deps.transfer(p.agentId, p.sessionId, p.from, p.to, p.remote?.profiles ?? p.binding?.profiles, p.cwd, {
      poolId: p.joinPoolId ?? p.poolId, canCommit, checkBackground, joining: p.joinPoolId !== undefined, binding: p.binding,
    })
  } catch (error) {
    return revoked ?? { kind: 'failed', error: String(error) }
  }
  if (revoked) return revoked
  if (checkBackground && !await checkBackground()) return revoked!
  const after = gate(p, deps)
  if (after !== null) return after
  if (!carried && !deps.unused?.(p)) return { kind: 'failed', error: 'Conversation unavailable. The pane was left unchanged.' }
  if (deps.revision?.(p.terminalId) !== revision || deps.interrupted?.(p) !== interrupted) return { kind: 'held', hold: 'settling' }
  deps.apply(p, carried)
  return carried ? { kind: 'switched' } : { kind: 'switched', fresh: true }
}
