import { useEffect } from 'react'
import type { PendingSwitch } from '@/lib/account-switch'
import type { SwitchOutcome } from '@/lib/account-switch-runner'
import { accountLabel, defaultAccountLabel } from '@/lib/agent-accounts'
import { blockKey, memberAvailability, nextPoolAccount, type MemberLookup } from '@/lib/account-pool'
import { accountUsageKey } from '@/lib/account-usage'
import { deliverHandoffBrief } from '@/lib/handoff-delivery'
import { collectLeaves } from '@/lib/layout-tree'
import { playChime } from '@/lib/notification-sound'
import { continuePromptFor } from '@/lib/pool-continue'
import { rotationAlerts, rotationEntry, rotationTitle, type RotationEvent } from '@/lib/pool-notify'
import { isSkipped, type MemberId, type PoolRotation } from '@/lib/pool-rotation'
import {
  afterSkippedTarget,
  afterTargetUnavailable,
  decideHardLimit,
  decideRotation,
  decideSwitchNow,
  isLimitedSwitch,
  pruneLeftAccounts,
  resolveLimitReset,
  sessionResumed,
  suppressionLifts,
  type RotationAction,
  type RotationSnapshot
} from '@/lib/pool-switch'
import { getTerminalGeneration } from '@/lib/terminal-registry'
import { HOLD_RECHECK_MS } from '@/lib/war-room-delivery'
import { onAgentLimit, type AgentLimitEvent } from '@/tauri/agent-state'
import { sendSystemNotification } from '@/tauri/notification'
import { onAgentSession } from '@/tauri/sessions'
import type { AccountPool } from '@/tauri/accounts'
import { currentMemberLookup, useAccountPoolStore } from '@/store/account-pool-store'
import { useAccountUsageStore } from '@/store/account-usage-store'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useAppStore } from '@/store/app-store'
import { useNotificationCenterStore } from '@/store/notification-center-store'
import { useNotificationPrefStore } from '@/store/notification-pref-store'
import { useSubagentStore } from '@/store/subagent-store'
import { usePendingSwitchStore } from '@/store/pending-switch-store'
import { usePoolRotationStore } from '@/store/pool-rotation-store'
import { useTerminalTitleStore } from '@/store/terminal-title-store'
import { requestPoolSwitch, setPoolLimitedCheck, setPoolSwitchObserver, setPoolTargetCheck } from './account-switch-runtime'

/**
 * App side of the account pool switch (SWA-114): feeds `lib/pool-switch`'s
 * deciders from the stores and applies their actions. Every move goes
 * through `requestPoolSwitch` (the SWA-110 queue, never forced), so the
 * gate that keeps a turn from being cut stays in one place. Entries are
 * created and dropped by SWA-113; this runtime only moves their phase.
 */

function findLeaf(terminalId: string) {
  for (const w of useAppStore.getState().workspaces) {
    const leaf = collectLeaves(w.layout).find((l) => l.terminalId === terminalId)
    if (leaf) return leaf
  }
  return undefined
}

const poolById = (poolId: string): AccountPool | undefined => useAccountPoolStore.getState().pools.find((p) => p.id === poolId)

/** The pool lookup with this cycle's skipped and left members hidden, so
 *  `nextPoolAccount` passes them by (`isSkipped`). */
function hidingLookup(pool: AccountPool, r: PoolRotation, also?: MemberId): MemberLookup {
  const base = currentMemberLookup(pool)
  return (m) => (isSkipped(r, m) || (also !== undefined && m === also) ? undefined : base(m))
}

function snapshotFor(terminalId: string, r: PoolRotation, now: number, also?: MemberId): RotationSnapshot | undefined {
  const pool = poolById(r.poolId)
  const leaf = findLeaf(terminalId)
  if (pool === undefined || leaf === undefined) return undefined
  const current: MemberId = leaf.accountId ?? null
  const pending = usePendingSwitchStore.getState().byId[terminalId]
  const agent = useAgentStateStore.getState().byId[terminalId]
  const blocked = useAccountPoolStore.getState().blocks[blockKey(current)]
  return {
    r,
    now,
    agentState: agent?.state,
    agentSinceMs: agent?.sinceMs,
    pendingPool: pending?.source === 'pool',
    pendingPoolTo: pending?.source === 'pool' ? pending.to ?? null : undefined,
    pendingUser: pending?.source === 'user',
    current,
    currentBlockedUntil: blocked !== undefined && blocked > now ? blocked : undefined,
    next: nextPoolAccount(pool, current, hidingLookup(pool, r, also), now),
    whenExhausted: pool.whenExhausted
  }
}

// Pools hold Claude Code profiles only, so the default member is Claude's.
const nameOf = (member: MemberId | undefined): string => {
  const { accounts, defaultNames } = useAgentAccountsStore.getState()
  return accountLabel(member ?? undefined, accounts, defaultAccountLabel('claude-code', defaultNames))
}

export function notifyPool(terminalId: string, e: RotationEvent): void {
  const detail = useTerminalTitleStore.getState().titles[terminalId] ?? ''
  useNotificationCenterStore.getState().add(rotationEntry(terminalId, detail, e, Date.now()))
  const prefs = useNotificationPrefStore.getState().prefs
  if (!rotationAlerts(prefs, e)) return
  if (prefs.sound) playChime('attention')
  if (prefs.system) void sendSystemNotification({ title: rotationTitle(e), body: detail })
}

/** Queues the move to `target` (phase already patched by the caller). A
 *  refusal other than a user's own queued pick ends the cycle: no retry. */
function queue(terminalId: string, target: MemberId): void {
  const r = usePoolRotationStore.getState().get(terminalId)
  if (r === undefined) return
  if (requestPoolSwitch(terminalId, target ?? undefined, continuePromptFor(r))) return
  const leaf = findLeaf(terminalId)
  if (usePendingSwitchStore.getState().byId[terminalId]?.source === 'user') return
  const store = usePoolRotationStore.getState()
  if (leaf !== undefined && (leaf.accountId ?? null) === target) {
    store.reset(terminalId, target)
    return
  }
  store.reset(terminalId)
  store.patch(terminalId, { suppressedFor: r.fromAccount, suppressedUntil: undefined, lastError: 'not-queued' })
  notifyPool(terminalId, { kind: 'failed', error: 'the pane cannot be moved (no resumable Claude Code session)' })
}

/** Drops a queued POOL switch of the pane; a user's own pick is never touched. */
export function dropPoolPending(terminalId: string): void {
  const pending = usePendingSwitchStore.getState()
  if (pending.byId[terminalId]?.source === 'pool') pending.drop(terminalId)
}

function apply(terminalId: string, action: RotationAction, current: MemberId): void {
  const store = usePoolRotationStore.getState()
  const r = store.get(terminalId)
  if (r === undefined) return
  switch (action.kind) {
    case 'none':
      return
    case 'queue': {
      // The pool's own stale switch (target skipped since): no observer, the
      // cycle goes on with the new pick.
      if (action.dropPending) dropPoolPending(terminalId)
      // The cycle's own account is where the pane stands NOW (a block or
      // hard limit may start a cycle SWA-113 never armed).
      const patch = { ...action.patch, fromAccount: current }
      if (r.phase === 'waiting-idle') store.patch(terminalId, patch)
      else if (!store.setPhase(terminalId, 'waiting-idle', patch)) return
      queue(terminalId, action.target)
      return
    }
    case 'requeue':
      queue(terminalId, action.target)
      return
    case 'wait-reset':
      if (action.dropPending) dropPoolPending(terminalId)
      store.setPhase(terminalId, 'waiting-reset', { ...action.patch, fromAccount: current })
      return
    case 'deliver': {
      const prompt = continuePromptFor(r)
      store.reset(terminalId, current)
      if (prompt === undefined) return
      // The same one-shot path as a saved prompt: holds on typing and turns,
      // checks generation and the agent process, never retried.
      deliverHandoffBrief(terminalId, getTerminalGeneration(terminalId), prompt, {
        held: () => undefined,
        delivered: () => undefined,
        pasted: (reason) => notifyPool(terminalId, { kind: 'continue-not-sent', error: `pasted, not submitted: ${reason}` }),
        failed: (error) => notifyPool(terminalId, { kind: 'continue-not-sent', error })
      })
      return
    }
    case 'timeout':
      if (continuePromptFor(r) !== undefined) {
        notifyPool(terminalId, {
          kind: 'continue-not-sent',
          error: action.resumed ? 'the agent did not become ready' : 'the resumed session did not report in'
        })
      }
      store.reset(terminalId, current)
      return
    case 'reset':
      store.reset(terminalId)
      return
  }
}

/** Cross-cycle memory upkeep: left accounts whose window reset are fair
 *  targets again; a suppression ends when the account is free again, the
 *  pane is elsewhere, or a cancelled wait's reset time passed with no live
 *  block (`suppressionLifts`). */
function upkeep(terminalId: string, r: PoolRotation, now: number): void {
  const pool = poolById(r.poolId)
  const leaf = findLeaf(terminalId)
  if (pool === undefined || leaf === undefined) return
  const lookup = currentMemberLookup(pool)
  const stateOf = (m: MemberId) => {
    const input = lookup(m)
    return input && memberAvailability(input, pool.threshold, now).state
  }
  const patch: Partial<PoolRotation> = {}
  if (r.leftAccounts.length > 0) {
    const left = pruneLeftAccounts(r.leftAccounts, stateOf)
    if (left.length !== r.leftAccounts.length) patch.leftAccounts = left
  }
  const current: MemberId = leaf.accountId ?? null
  const blockedUntil = useAccountPoolStore.getState().blocks[blockKey(current)]
  if (suppressionLifts(r, { current, state: stateOf(current), blockedUntil, now })) {
    patch.suppressedFor = undefined
    patch.suppressedUntil = undefined
  }
  if (Object.keys(patch).length > 0) usePoolRotationStore.getState().patch(terminalId, patch)
}

function tickPane(terminalId: string, now = Date.now()): void {
  const before = usePoolRotationStore.getState().get(terminalId)
  if (before === undefined) return
  upkeep(terminalId, before, now)
  const r = usePoolRotationStore.getState().get(terminalId)
  if (r === undefined) return
  const s = snapshotFor(terminalId, r, now)
  if (s !== undefined) apply(terminalId, decideRotation(s), s.current)
}

export function tickPoolRotations(): void {
  for (const id of Object.keys(usePoolRotationStore.getState().byId)) tickPane(id)
}

function onSwitchOutcome(p: PendingSwitch, outcome: SwitchOutcome): void {
  const store = usePoolRotationStore.getState()
  const r = store.get(p.terminalId)
  if (r === undefined || r.phase !== 'waiting-idle') return
  const now = Date.now()
  const from: MemberId = p.from ?? null
  switch (outcome.kind) {
    case 'held':
    case 'stale':
      return
    case 'switched':
      store.setPhase(p.terminalId, 'switching', {
        switchedAt: now,
        lastSwitchedAt: now,
        fromGeneration: p.generation,
        leftAccounts: [...r.leftAccounts.filter((m) => m !== from), from]
      })
      notifyPool(p.terminalId, { kind: 'switched', from: nameOf(from), to: nameOf(p.to) })
      return
    case 'dropped':
      if (outcome.reason === 'closed') return
      if (outcome.reason === 'cancelled') {
        // The user cancelled the pool's move: end the cycle and record it as
        // rotated, so neither the requeue nor the same trigger brings it back
        // this cycle (`lastRotationCycle` survives the reset).
        store.reset(p.terminalId)
        store.patch(p.terminalId, { lastRotationCycle: r.cycleKey ?? r.lastRotationCycle })
        return
      }
      if (outcome.reason === 'done') {
        store.reset(p.terminalId, p.to ?? null)
        return
      }
      if (outcome.reason === 'target-unavailable' && r.skipped.includes(p.to ?? null)) {
        // Skipped by the user while queued (`targetOk` refuses skipped
        // members): a choice, not a failed target, so the one re-pick stays
        // unspent and a free member is still reached.
        const s = snapshotFor(p.terminalId, r, now)
        if (s !== undefined) apply(p.terminalId, afterSkippedTarget(s), s.current)
        return
      }
      if (outcome.reason === 'target-unavailable') {
        const s = snapshotFor(p.terminalId, r, now, p.to ?? null)
        if (s !== undefined) {
          apply(p.terminalId, afterTargetUnavailable(s, p.to ?? null), s.current)
          return
        }
      }
      break
    case 'failed':
      break
  }
  // Failure keeps the old account; no automatic retry for it this window.
  const error = outcome.kind === 'failed' ? outcome.error : outcome.kind === 'dropped' ? outcome.reason : 'unknown'
  store.reset(p.terminalId)
  store.patch(p.terminalId, { suppressedFor: from, suppressedUntil: undefined, lastError: error })
  notifyPool(p.terminalId, { kind: 'failed', error })
}

/** A hard limit: block the account for every pane and pool, then move this
 *  pane. Blocks are only written for pool members (the file is the pools'). */
function onLimit(e: AgentLimitEvent): void {
  const leaf = findLeaf(e.terminalId)
  if (leaf === undefined) return
  // Rust matched a Claude subscription StopFailure to this pane's own
  // active process. It can strand SubagentStart counts without matching
  // stops, including on manual switches and accounts outside any pool.
  const generation = getTerminalGeneration(e.terminalId)
  if (leaf.agentId === 'claude-code' && generation !== undefined) {
    useSubagentStore.getState().noteLimit(e.terminalId, generation, e.atMs)
  }
  const now = Date.now()
  const account: MemberId = leaf.accountId ?? null
  const usage = useAccountUsageStore.getState().byAccount[accountUsageKey('claude-code', leaf.accountId)]
  const window = e.window === 'five-hour' ? usage?.fiveHour : usage?.sevenDay
  const until = resolveLimitReset(e.reset, e.window, window?.resetsAt, now)
  const pools = useAccountPoolStore.getState()
  const pooled = pools.pools.some((p) => p.provider === 'claude-code' && p.members.includes(account))
  const existing = pools.blocks[blockKey(account)]
  if (pooled && (existing === undefined || existing < until)) {
    void pools.setBlock(account, until).catch((err) => console.warn('account pool block failed', err))
  }
  // The block that stays is the later one; this pane's cycle must carry the
  // same reset as the "blocked" cycle other ticks derive from it (one key).
  const blockedUntil = pooled && existing !== undefined && existing > until ? existing : until
  const r = usePoolRotationStore.getState().get(e.terminalId)
  if (r === undefined) return
  // Queued off a block while this pane still worked: its turn has now been
  // cut off too, so the continue prompt must say so (it is built at delivery).
  if (r.phase === 'waiting-idle' && r.trigger === 'blocked') {
    usePoolRotationStore.getState().patch(e.terminalId, { trigger: 'hard-limit', handoffs: r.handoffs === 'written' ? 'written' : 'none' })
    return
  }
  const s = snapshotFor(e.terminalId, r, now)
  if (s !== undefined) apply(e.terminalId, decideHardLimit({ ...s, currentBlockedUntil: blockedUntil }, blockedUntil), s.current)
}

function switchNow(terminalId: string): void {
  const r = usePoolRotationStore.getState().get(terminalId)
  if (r === undefined) return
  const s = snapshotFor(terminalId, r, Date.now())
  if (s === undefined) return
  const action = decideSwitchNow(s)
  if (action.kind === 'none' && s.next.account === undefined) notifyPool(terminalId, { kind: 'exhausted' })
  apply(terminalId, action, s.current)
}

/** Usable target of a queued pool switch, checked right before the copy
 *  and again before the rebind. `unknown` counts (user decision). No pool or
 *  no rotation entry (pane left the pool, pool deleted, locked) = no pool
 *  move at all; a member the user skipped since is not a target either. The
 *  leaf's own `poolId` is the live truth: the rotation entry outlives a
 *  "Leave pool" until the next wrap-up tick drops it. */
function targetOk(p: PendingSwitch): boolean {
  const r = usePoolRotationStore.getState().get(p.terminalId)
  const pool = r && poolById(r.poolId)
  if (r === undefined || pool === undefined) return false
  if (findLeaf(p.terminalId)?.poolId !== r.poolId) return false
  const to: MemberId = p.to ?? null
  if (r.skipped.includes(to)) return false
  const input = currentMemberLookup(pool)(to)
  return input !== undefined && memberAvailability(input, pool.threshold, Date.now()).state !== 'unavailable'
}

/** A pool switch off an account that hit its hard limit, or is blocked:
 *  its subagents died with the limit and its holds are bounded
 *  (`waiveHolds`). */
function limitedSwitch(p: PendingSwitch): boolean {
  const trigger = usePoolRotationStore.getState().get(p.terminalId)?.trigger
  return isLimitedSwitch(trigger, useAccountPoolStore.getState().blocks[blockKey(p.from ?? null)], Date.now())
}

/** Mount once in App, beside `useAccountSwitchScheduler`. */
export function usePoolRotationRuntime(): void {
  useEffect(() => {
    setPoolSwitchObserver(onSwitchOutcome)
    setPoolTargetCheck(targetOk)
    setPoolLimitedCheck(limitedSwitch)
    usePoolRotationStore.getState().setHandlers({ switchNow })
    const unlistenLimit = onAgentLimit(onLimit)
    const unlistenSession = onAgentSession((e) => {
      const r = usePoolRotationStore.getState().get(e.terminalId)
      if (!sessionResumed(r, getTerminalGeneration(e.terminalId))) return
      usePoolRotationStore.getState().patch(e.terminalId, { resumedAt: Date.now() })
      tickPane(e.terminalId)
    })
    const timer = window.setInterval(tickPoolRotations, HOLD_RECHECK_MS)
    const unsubscribe = useAgentStateStore.subscribe((cur, prev) => {
      for (const id of Object.keys(usePoolRotationStore.getState().byId)) {
        if (cur.byId[id] !== prev.byId[id]) tickPane(id)
      }
    })
    return () => {
      window.clearInterval(timer)
      unsubscribe()
      setPoolSwitchObserver(undefined)
      setPoolTargetCheck(undefined)
      setPoolLimitedCheck(undefined)
      usePoolRotationStore.getState().setHandlers({ switchNow: undefined })
      void unlistenLimit.then((fn) => fn())
      void unlistenSession.then((fn) => fn())
    }
  }, [])
}
