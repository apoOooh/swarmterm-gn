/**
 * Subscription switch of a live agent pane (SWA-64 → SWA-110). Pure rules;
 * `account-switch-runner` wires them to the stores, the transfer and the
 * respawn.
 *
 * The session is copied into the target profile while the old agent still
 * runs, so a copy taken mid-turn would miss the turn being written. A busy
 * pane therefore QUEUES the switch (it used to refuse it) and the runner
 * performs it once the pane is truly done. "Done" is stricter than the War
 * Room's delivery gate: the respawn ends the CLI, so running subagents would
 * be killed and an unsent draft in the input box would be lost. For pool
 * moves the runner also checks background commands independently of hooks.
 *
 * The same path serves the account pool (SWA-111, `source: 'pool'`), which
 * may add a prompt to send after the resumed session is up.
 */
import type { AgentEngineState } from '@/lib/agent-state/types'
import { deliveryHoldReason, type HoldReason } from '@/lib/war-room-nudge'

export type SwitchSource = 'user' | 'pool'

export type TransferProfiles = { from: string | null; to: string | null }

export interface SwitchBinding {
  profiles?: TransferProfiles
  expectedPool?: import('@/tauri/accounts').AccountPool
  fromIdentity?: string
  toIdentity?: string
}

export interface TransferGuard {
  /** Source transcript revision from a verified Resume selection. */
  revision?: string
  poolId?: string
  joining: boolean
  binding?: SwitchBinding
  canCommit: () => boolean
  checkBackground?: () => Promise<boolean>
}

export interface PendingSwitch {
  binding?: SwitchBinding
  terminalId: string
  leafId: string
  agentId: string
  /** The conversation being carried. */
  sessionId: string
  /** pty generation the switch was queued against; a restart drops it. */
  generation: number | undefined
  /** `undefined` = the default profile, on both sides. */
  from: string | undefined
  to: string | undefined
  /** A remote pick remains bound to its controller and profile catalog. */
  remote?: { authorized: () => boolean; profiles: TransferProfiles; allowHold?: 'subagents' | 'draft' | 'background' }
  /** Opaque set of live jobs displayed at the last hold. Consent is valid
   *  for just that set, on the same queued move and for one attempt. */
  backgroundRevision?: string
  /** Keep checking work after a cutoff expires or another hold intervenes. */
  backgroundRequired?: boolean
  backgroundApproval?: () => boolean
  source: SwitchSource
  /** A provisional pool join must be abandoned on leave, cancellation or failure. */
  joinPoolId?: string
  /** Pool at the time the automatic move was queued, never a later binding. */
  poolId?: string
  /** Expected session folder and live process when the request was queued. */
  cwd?: string
  spawnId?: string
  /** SWA-111: sent once the resumed session is up. */
  continuePrompt?: string
  queuedAt: number
  /** The user chose "Switch now" on a subagent or draft hold: a lost
   *  SubagentStop must not hold the switch for 30 min, and a hint Claude
   *  draws in the box without DIM reads as a draft that never goes away.
   *  Never waives a turn or a question. */
  force?: { hold: 'subagents' | 'draft' | 'typing'; valid: () => boolean }
}

/** Why a switch cannot run yet. `settling` = idle, but too fresh to trust.
 *  `hidden` = ready, but the pane is not mounted (drawer, zoomed sibling,
 *  floating in a background workspace): only TerminalPane's effect respawns
 *  on the account change, and a remount starts from the new account, so
 *  applying now would relabel the pane while the old CLI keeps running. */
export type SwitchHold = Exclude<HoldReason, 'pane-busy'> | 'subagents' | 'settling' | 'hidden' | 'background' | 'background-unknown'

/** A fresh idle must hold this long before the CLI is ended under it: an
 *  idle mark between two tool calls of the same turn must not count. Same
 *  dwell the War Room uses before trusting the detector. */
export const SWITCH_IDLE_DWELL_MS = 1500

export interface SwitchSnapshot {
  /** Raw engine state; undefined when the pane has no engine entry. */
  agentState?: AgentEngineState
  /** ms epoch the engine entered `agentState`. */
  agentSinceMs?: number
  focused: boolean
  lastKeyAt: number | undefined
  dirty: boolean
  draft: boolean
  /** Subagents started and not yet stopped in this pane generation. */
  subagents: number
  /** The pane's TerminalPane is mounted, so an account change respawns it. */
  mounted: boolean
  /** Affirmative live evidence when considering a stale detector state. */
  liveComposer?: boolean
  /** Empty message field with a verified Claude scheduled retry. */
  retry?: boolean
  /** An active question or menu always wins over a stale idle signal. */
  dialog?: boolean
}

/**
 * A pool switch off an account that hit its hard limit (or is blocked) may
 * wait at most this long (lead decision 2026-12-17): the account cannot run
 * another turn, so an agent-state hold that outlives the bound is stale by
 * definition (a lost Stop, a dirty flag never cleared). Past it a draft in
 * the input box, active typing and a hidden pane still hold: the user's text
 * is never lost (lead decision 2026-12-17).
 */
export const LIMITED_HOLD_MAX_MS = 15 * 60_000

/** How a queued switch relaxes the raw snapshot before `switchHold`. */
export interface HoldWaiver {
  /** "Switch now" (`PendingSwitch.force`). */
  force?: 'subagents' | 'draft' | 'typing'
  /** Pool switch whose trigger is hard-limit/blocked and whose source
   *  account has a live block (`isLimitedSwitch`). */
  limited: boolean
  /** ms since the switch was queued. */
  waitedMs: number
}

/**
 * The snapshot the gate judges. "Switch now" waives subagents, draft and
 * typing, never a turn or a question. Limited accounts can retain stale
 * hook counts. The pool runner independently checks for live work even
 * then. Past `LIMITED_HOLD_MAX_MS` a proven empty composer can correct a
 * stale detector. An open dialog, draft, typing and a hidden pane still hold.
 */
export function waiveHolds(s: SwitchSnapshot, w: HoldWaiver): SwitchSnapshot {
  let out = s
  if (w.force === 'subagents') out = { ...out, subagents: 0 }
  // Discarding the visible draft also discards its associated typing marker.
  // A stale typing marker alone cannot authorize losing a new visible draft.
  if (w.force === 'draft') out = { ...out, draft: false, dirty: false, lastKeyAt: undefined }
  if (w.force === 'typing') out = { ...out, dirty: false, lastKeyAt: undefined }
  if (w.limited) out = { ...out, subagents: 0 }
  if (w.limited && w.waitedMs >= LIMITED_HOLD_MAX_MS && s.liveComposer && !s.dialog) {
    out = { ...out, dirty: false }
    if (out.agentState !== undefined) out = { ...out, agentState: 'idle', agentSinceMs: 0 }
  }
  return out
}

export function switchHold(s: SwitchSnapshot, now: number): SwitchHold | null {
  const hold = agentHold(s, now)
  return hold === null && !s.mounted ? 'hidden' : hold
}

function agentHold(s: SwitchSnapshot, now: number): SwitchHold | null {
  if (s.dialog) return 'agent-blocked'
  const hold = deliveryHoldReason(s, now)
  if (hold === 'agent-blocked' || hold === 'agent-working') return hold
  // Before draft/typing: subagents keep running whatever the user does.
  if (s.subagents > 0) return 'subagents'
  if (hold !== null) return hold === 'pane-busy' ? null : hold
  // No engine verdict (plain detector-less pane): the direct switch never
  // waited here either, so neither does the queue.
  if (s.agentState !== 'idle') return null
  if (s.agentSinceMs === undefined || now - s.agentSinceMs < SWITCH_IDLE_DWELL_MS) return 'settling'
  return null
}

export type SwitchRequest =
  | { kind: 'run-now' }
  | { kind: 'queue' }
  | { kind: 'replace' }
  | { kind: 'cancel' }
  | { kind: 'noop' }

/**
 * What a pick in the pane's subscription menu means. With a switch already
 * queued, the current account cancels it and another one replaces the
 * target — even if the pane went idle meanwhile, the runner then performs
 * the replaced switch at once.
 */
export function requestSwitch(input: {
  current: string | undefined
  to: string | undefined
  pending?: PendingSwitch
  hold: SwitchHold | null
}): SwitchRequest {
  const { current, to, pending, hold } = input
  if (pending !== undefined) {
    if (to === current) return { kind: 'cancel' }
    return to === pending.to ? { kind: 'noop' } : { kind: 'replace' }
  }
  if (to === current) return { kind: 'noop' }
  return hold === null ? { kind: 'run-now' } : { kind: 'queue' }
}

export interface PaneFacts {
  cwd?: string
  spawnId?: string
  agentId: string
  sessionId: string | undefined
  accountId: string | undefined
  generation: number | undefined
}

/** `target-unavailable` (SWA-114): a pool switch whose target turned
 *  unavailable (limit, block, logged out) while it was queued. `cancelled`:
 *  the user cancelled the queued switch (only reported to the pool observer;
 *  the runner never returns it). */
export type SourceDrop = 'source-reset' | 'outdated'
export type DropReason = 'closed' | 'agent-changed' | 'session-changed' | 'restarted' | 'done' | 'account-changed' | 'target-unavailable' | 'remote-authorization-lost' | SourceDrop | 'cancelled'

/** Why a queued switch no longer applies to its pane, or null while it does. */
export function invalidates(p: PendingSwitch, pane: PaneFacts | undefined): DropReason | null {
  if (pane === undefined) return 'closed'
  if (pane.agentId !== p.agentId) return 'agent-changed'
  if (pane.accountId === p.to) return 'done'
  if (pane.accountId !== p.from) return 'account-changed'
  if (pane.sessionId !== p.sessionId) return 'session-changed'
  if (pane.generation !== p.generation) return 'restarted'
  if (p.spawnId !== undefined && pane.spawnId !== p.spawnId) return 'restarted'
  if (p.cwd !== undefined && pane.cwd !== p.cwd) return 'restarted'
  return null
}

const HOLD_COPY: Record<SwitchHold, string> = {
  'agent-working': 'Switches after this turn: the agent is still working.',
  'agent-blocked': 'Switches once the agent is no longer waiting for your answer and the turn has ended.',
  subagents: 'Switches once the running subagents have finished.',
  background: 'Waiting for background commands or helpers to finish. Switching now may stop them.',
  'background-unknown': 'Waiting to verify whether background commands or helpers are still running.',
  draft: 'Switches once the unsent text in the input box is sent or cleared.',
  typing: 'Switches once you stop typing in this pane.',
  settling: 'Switching…',
  hidden: 'Switches once the pane is shown again.'
}

const HOLD_SHORT: Record<Exclude<SwitchHold, 'subagents'>, string> = {
  'agent-working': 'agent working',
  'agent-blocked': 'agent waits for you',
  background: 'background commands or helpers running',
  'background-unknown': 'checking background work',
  draft: 'draft in input',
  typing: 'typing',
  settling: 'settling',
  hidden: 'pane hidden'
}

/** Holds the limited bound releases (`waiveHolds`): the chip counts down
 *  to `LIMITED_HOLD_MAX_MS` only for these. */
export function boundReleases(hold: SwitchHold): boolean {
  return hold === 'agent-working' || hold === 'agent-blocked'
}

/** A few words naming a hold, for the pool chip (`2 subagents`). */
export function holdShort(hold: SwitchHold, subagents: number): string {
  if (hold !== 'subagents') return HOLD_SHORT[hold]
  return subagents === 1 ? '1 subagent' : subagents > 1 ? `${subagents} subagents` : 'subagents'
}

/** Tooltip sentence of a hold. */
export const holdCopy = (hold: SwitchHold): string => HOLD_COPY[hold]

/** Header text for a queued switch: label on the account button plus tooltip. */
export function switchLabel(
  p: PendingSwitch,
  nameOf: (accountId: string | undefined) => string,
  hold: SwitchHold | null
): { label: string; reason: string } {
  return {
    label: `${nameOf(p.from)} → ${nameOf(p.to)}`,
    reason: hold === null ? 'Switching…' : HOLD_COPY[hold]
  }
}
