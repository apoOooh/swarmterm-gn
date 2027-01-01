import { useEffect } from 'react'
import type { PendingSwitch, SourceDrop } from '@/lib/account-switch'
import type { SwitchOutcome } from '@/lib/account-switch-runner'
import { accountLabel, defaultAccountLabel } from '@/lib/agent-accounts'
import { blockKey, memberAvailability, nextPoolAccount, weeklyThreshold, type MemberLookup } from '@/lib/account-pool'
import { accountUsageKey, usageWindow } from '@/lib/account-usage'
import { deliverHandoffBrief } from '@/lib/handoff-delivery'
import { collectLeaves } from '@/lib/layout-tree'
import { playChime } from '@/lib/notification-sound'
import { continuePromptFor, verifiedContinuePrompt } from '@/lib/pool-continue'
import { rotationAlerts, rotationEntry, rotationTitle, type RotationEvent } from '@/lib/pool-notify'
import { rotationLog } from '@/lib/pool-log'
import { poolReasonText } from '@/lib/pool-reason'
import { isSkipped, type MemberId, type PoolRotation, type RotationReason } from '@/lib/pool-rotation'
import { RESET_GRACE_MS } from '@/lib/pool-wait'
import { crossedWindow, SOURCE_RESET_GUARD_MS, usageCycleKey } from '@/lib/pool-wrapup'
import { canContinue, livePoolProcess, memberIdentity, nativeRetry, poolById, poolInventoryReady, suppressionEnd } from './pool-runtime-binding'
import {
  afterSkippedTarget,
  afterTargetUnavailable,
  decideHardLimit,
  decideRotation,
  decideSwitchNow,
  isLimitedSwitch,
  limitCycleKey,
  pruneLeftAccounts,
  resolveLimitReset,
  sessionResumed,
  suppressionLifts,
  type RotationAction,
  type RotationSnapshot
} from '@/lib/pool-switch'
import { getRemoteInput, getTerminalGeneration, getTerminalSpawnId } from '@/lib/terminal-registry'
import { HOLD_RECHECK_MS } from '@/lib/war-room-delivery'
import { onAgentLimit, type AgentLimitEvent } from '@/tauri/agent-state'
import { reportPoolAlert, reportLimitAlert } from '@/lib/pool-alerts'
import { poolLog } from '@/tauri/diagnostics'
import { sendSystemNotification } from '@/tauri/notification'
import { onAgentSession } from '@/tauri/sessions'
import type { AccountPool } from '@/tauri/accounts'
import { currentMemberLookup, useAccountPoolStore } from '@/store/account-pool-store'
import { useAccountUsageStore } from '@/store/account-usage-store'
import { refreshClaudeEventLogin, useAgentAccountsStore } from '@/store/agent-accounts-store'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useAppStore } from '@/store/app-store'
import { useNotificationCenterStore } from '@/store/notification-center-store'
import { useNotificationPrefStore } from '@/store/notification-pref-store'
import { useSubagentStore } from '@/store/subagent-store'
import { usePendingSwitchStore } from '@/store/pending-switch-store'
import { usePoolRotationStore } from '@/store/pool-rotation-store'
import { useTerminalTitleStore } from '@/store/terminal-title-store'
import { requestPoolSwitch, sessionCopyPending, setPoolLimitedCheck, setPoolSwitchObserver, setPoolTargetCheck, setSessionCopyObserver } from './account-switch-runtime'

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

// A fixed pane has no rotation entry. Keep its authenticated cutoff separate
// from the shared block: a sibling on the same account has no work to resume.
const fixedLimits = new Map<string, { event: AgentLimitEvent; account: MemberId; until: number; pooled: boolean }>()
// A delayed or repeated StopFailure can arrive after the next turn ended.
const lastWorkAt = new Map<string, number>()

function currentFixedLimit(id: string, now: number): boolean {
  const hit = fixedLimits.get(id)
  if (!hit) return false
  const { event, account, until, pooled } = hit
  const leaf = findLeaf(id)
  const login = useAgentAccountsStore.getState().statuses[accountUsageKey('claude-code', account ?? undefined)]
  // Profiles outside all pools never get a shared block. Their own
  // authenticated event still expires at its original reset.
  return now < until && (!pooled || (useAccountPoolStore.getState().blocks[blockKey(account)] ?? 0) >= until) &&
    login?.state === 'connected' && login.identity === event.identity &&
    !!leaf && !leaf.unverifiedSession && (leaf.accountId ?? null) === account &&
    (leaf.sessionId ?? leaf.resumeSessionId) === event.sessionId && livePoolProcess(leaf, event.spawnId)
}

function pruneFixedLimits(): void {
  for (const id of fixedLimits.keys()) if (!currentFixedLimit(id, Date.now())) fixedLimits.delete(id)
}

// The persisted account block only has a deadline. Enrich it from an
// authenticated event when available, never guess a window from its length.
const limitWindows = new Map<MemberId, { until: number; identity: string; window: AgentLimitEvent['window'] }>()

function blockReason(pool: AccountPool, account: MemberId, until: number): RotationReason | undefined {
  const event = limitWindows.get(account)
  if (!event || event.until !== until || event.identity !== memberIdentity(account)) return
  const weekly = event.window === 'weekly'
  return { window: weekly ? 'seven-day' : 'five-hour', pct: 100,
    threshold: weekly ? weeklyThreshold(pool) : pool.threshold, resetsAt: until / 1000 }
}

/** Re-read both windows before queueing and at every transfer gate. A
 *  near block can still leave another window requiring a move. A stopped
 *  hard limit owes its pane a continuation, a threshold alone does not. */
function sourceVerdict(r: PoolRotation, pool: AccountPool, now: number): {
  reason?: RotationReason; cycleKey?: string; stop?: SourceDrop | number
} {
  if (!r.trigger || r.trigger === 'manual' || r.confirmedTarget !== undefined) return {}
  const own = currentMemberLookup(pool)(r.fromAccount)
  const hit = crossedWindow(own?.usage, pool, now)
  if (r.trigger === 'threshold') {
    if (hit && usageCycleKey(r.fromAccount, hit, own?.usage) === r.cycleKey) return { reason: hit }
    if (r.reason?.resetsAt && r.reason.resetsAt * 1000 <= now + SOURCE_RESET_GUARD_MS) {
      if (hit && hit.window !== r.reason.window) return { reason: hit, cycleKey: usageCycleKey(r.fromAccount, hit, own?.usage) }
      return { stop: 'source-reset' }
    }
    return { stop: 'outdated' }
  }
  const until = own?.blockedUntil ?? r.limitUntil
  if (until !== undefined && until <= now + SOURCE_RESET_GUARD_MS) {
    if (hit) return { reason: hit }
    return { stop: until }
  }
  return { reason: (until ? blockReason(pool, r.fromAccount, until) : undefined) ?? hit ?? r.reason }
}

/** Reuse the delivered handoff when the other limit still warrants a
 *  rotation. Keep the queue, switch log and phone on the same live reason. */
function refreshSource(terminalId: string, r: PoolRotation, pool: AccountPool, now: number): SourceDrop | number | undefined {
  const { stop, reason, cycleKey } = sourceVerdict(r, pool, now)
  if (r.phase === 'waiting-idle' && reason && (cycleKey || reason.window !== r.reason?.window ||
      reason.pct !== r.reason.pct || reason.threshold !== r.reason.threshold || reason.resetsAt !== r.reason.resetsAt)) {
    usePoolRotationStore.getState().patch(terminalId, { reason, ...(cycleKey && { cycleKey, lastRotationCycle: cycleKey }) })
  }
  return stop
}

/** Recheck before each deferred write. A pane id can survive both a
 *  conversation change and a second process replacement. */
function stillResumed(id: string, r: PoolRotation): boolean {
  const leaf = findLeaf(id)
  return !!leaf && leaf.agentId === 'claude-code' && leaf.poolId === r.poolId && r.target !== undefined &&
    (leaf.accountId ?? null) === r.target && poolById(r.poolId)?.members.includes(r.target) === true &&
    r.sessionId !== undefined && (leaf.sessionId ?? leaf.resumeSessionId) === (r.copiedSessionId ?? r.sessionId) &&
    r.fromGeneration !== undefined && getTerminalGeneration(id) === r.fromGeneration + 1 &&
    livePoolProcess(leaf, r.spawnId)
}

async function continueMoved(id: string, r: PoolRotation): Promise<void> {
  if (r.target === undefined || continuePromptFor(r) === undefined) return
  const target = r.target
  const identity = r.targetIdentity ?? memberIdentity(target)
  const agent = useAgentStateStore.getState().byId[id]
  const valid = (): boolean => {
    const current = usePoolRotationStore.getState().get(id)
    const live = useAgentStateStore.getState().byId[id]
    return current?.phase === 'idle' && current.lastSwitchedAt === r.lastSwitchedAt &&
      live?.state === 'idle' && live.sinceMs === agent?.sinceMs && stillResumed(id, r) &&
      canContinue(r.poolId, target, identity) && !nativeRetry(id)
  }
  if (!valid()) return
  try {
    const prompt = await verifiedContinuePrompt(r, 'moved')
    if (prompt === undefined || !valid()) return
    deliverHandoffBrief(id, getTerminalGeneration(id), prompt, {
      held: () => undefined,
      delivered: () => undefined,
      pasted: (reason) => notifyPool(id, { kind: 'continue-not-sent', error: `pasted, not submitted: ${reason}` }),
      failed: (error) => notifyPool(id, { kind: 'continue-not-sent', error })
    }, undefined, { pool: true, valid })
  } catch {
    if (valid()) notifyPool(id, { kind: 'continue-not-sent', error: 'could not verify the handoff' })
  }
}

/** The pool lookup with this cycle's skipped and left members hidden, so
 *  `nextPoolAccount` passes them by (`isSkipped`). */
function hidingLookup(pool: AccountPool, r: PoolRotation, also?: MemberId): MemberLookup {
  const base = currentMemberLookup(pool)
  return (m) => (isSkipped(r, m) || (also !== undefined && m === also) ? undefined : base(m))
}

function snapshotFor(terminalId: string, r: PoolRotation, now: number, also?: MemberId): RotationSnapshot | undefined {
  const pool = poolById(r.poolId)
  const leaf = findLeaf(terminalId)
  // A reattached pane whose conversation is not proven yet cannot be moved.
  // Deciding now would end the cycle as `not-queued` and suppress rotation.
  if (!pool || !leaf || leaf.unverifiedSession || leaf.poolId !== r.poolId || leaf.agentId !== pool.provider ||
      !pool.members.includes(leaf.accountId ?? null)) return undefined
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

export function notifyPool(terminalId: string, e: RotationEvent, reason?: RotationReason): void {
  const title = useTerminalTitleStore.getState().titles[terminalId]
  const detail = [reason && poolReasonText(reason), title].filter(Boolean).join(' · ')
  useNotificationCenterStore.getState().add(rotationEntry(terminalId, detail, e, Date.now()))
  reportPoolAlert(terminalId, e)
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
  store.patch(terminalId, { suppressedFor: r.fromAccount, suppressedUntil: suppressionEnd(r, r.fromAccount, Date.now()), lastError: 'not-queued' })
  poolLog(terminalId, 'failed', { error: 'not-movable' })
  notifyPool(terminalId, { kind: 'failed', error: 'the pane cannot be moved (no resumable Claude Code session)' })
}

/** Drops a queued POOL switch of the pane; a user's own pick is never touched.
 *  `superseded` = the decider chose another step, `outdated` = the pane's
 *  session, process, login or usage window changed, `left-pool`. */
export function dropPoolPending(terminalId: string, reason: 'superseded' | 'left-pool' | SourceDrop): void {
  const pending = usePendingSwitchStore.getState()
  if (pending.byId[terminalId]?.source !== 'pool') return
  poolLog(terminalId, 'dropped', { reason, ...rotationLog(usePoolRotationStore.getState().get(terminalId)) })
  pending.drop(terminalId)
}

function stopAtSource(terminalId: string, r: PoolRotation, pool: AccountPool, stop: SourceDrop | number, now: number): void {
  const store = usePoolRotationStore.getState()
  dropPoolPending(terminalId, typeof stop === 'number' ? 'source-reset' : stop)
  if (typeof stop !== 'number') {
    store.reset(terminalId, r.fromAccount)
    return
  }
  const patch = { ...r, target: undefined, resumeAt: stop + RESET_GRACE_MS,
    waitMode: r.waitMode ?? pool.whenExhausted, waitingSince: r.waitingSince ?? now }
  if (r.phase === 'waiting-reset') store.patch(terminalId, patch)
  else store.setPhase(terminalId, 'waiting-reset', patch)
}

function apply(terminalId: string, action: RotationAction, current: MemberId, limitUntil?: number): void {
  const store = usePoolRotationStore.getState()
  const r = store.get(terminalId)
  if (r === undefined) return
  if (action.kind === 'queue' || action.kind === 'wait-reset') {
    const now = Date.now()
    const pool = poolById(r.poolId)
    if (!pool) return
    const patch = action.patch
    if (patch.trigger === 'blocked' || patch.trigger === 'hard-limit') {
      patch.limitUntil = limitUntil ?? useAccountPoolStore.getState().blocks[blockKey(current)]
      patch.reason = patch.limitUntil ? blockReason(pool, current, patch.limitUntil) : undefined
    }
    const next = { ...r, ...patch, fromAccount: current }
    const verdict = sourceVerdict(next, pool, now)
    if (verdict.stop !== undefined) {
      const leaf = findLeaf(terminalId)
      stopAtSource(terminalId, { ...next, sessionId: leaf?.sessionId ?? leaf?.resumeSessionId,
        spawnId: getTerminalSpawnId(terminalId), fromIdentity: memberIdentity(current) }, pool, verdict.stop, now)
      return
    }
    patch.reason = verdict.reason
    if (verdict.cycleKey) patch.cycleKey = patch.lastRotationCycle = verdict.cycleKey
  }
  switch (action.kind) {
    case 'none':
      return
    case 'queue': {
      // The pool's own stale switch (target skipped since): no observer, the
      // cycle goes on with the new pick.
      if (action.dropPending) dropPoolPending(terminalId, 'superseded')
      // The cycle's own account is where the pane stands NOW (a block or
      // hard limit may start a cycle SWA-113 never armed).
      const leaf = findLeaf(terminalId)
      const patch = { ...action.patch, fromAccount: current,
        fromIdentity: r.fromIdentity ?? memberIdentity(current),
        ...(action.patch.trigger === 'manual' ? { confirmedTarget: action.target } : {}),
        sessionId: leaf?.sessionId ?? leaf?.resumeSessionId, spawnId: getTerminalSpawnId(terminalId) }
      if (r.phase === 'waiting-idle') store.patch(terminalId, patch)
      else if (!store.setPhase(terminalId, 'waiting-idle', patch)) return
      // The fallback of a notice that never got out (unsent text in the box,
      // no tool call to carry it): the move is right, moving in silence is not.
      if (r.phase === 'preparing' && r.trigger === 'threshold' && r.noticeAt === undefined && action.patch.trigger === 'threshold') {
        poolLog(terminalId, 'notice-undelivered')
        notifyPool(terminalId, { kind: 'not-warned' })
      }
      queue(terminalId, action.target)
      return
    }
    case 'requeue':
      queue(terminalId, action.target)
      return
    case 'wait-reset': {
      if (action.dropPending) dropPoolPending(terminalId, 'superseded')
      const leaf = findLeaf(terminalId)
      store.setPhase(terminalId, 'waiting-reset', { ...action.patch, fromAccount: current,
        sessionId: leaf?.sessionId ?? leaf?.resumeSessionId, spawnId: getTerminalSpawnId(terminalId) })
      return
    }
    case 'notice-timeout':
      store.reset(terminalId)
      notifyPool(terminalId, { kind: 'failed', error: 'the wrap-up did not start a turn' })
      return
    case 'deliver': {
      // The recheck timer comes back. Bounded by the dialog on screen and
      // the grace periods inside.
      if (sessionCopyPending(terminalId, r.resumedAt ?? 0)) return
      store.reset(terminalId, current)
      if (r.continued) return
      const leaf = findLeaf(terminalId)
      if (continuePromptFor(r) !== undefined && (leaf?.sessionId ?? leaf?.resumeSessionId) !== (r.copiedSessionId ?? r.sessionId)) {
        // The user answered Claude's copy dialog, or used /clear or /resume.
        // Unprovable which one, so never write into it, but say so.
        poolLog(terminalId, 'continue-skipped')
        notifyPool(terminalId, { kind: 'continue-not-sent', error: 'the pane is now in another conversation' })
        return
      }
      void continueMoved(terminalId, r)
      return
    }
    case 'timeout':
      if (!action.resumed || continuePromptFor(r) !== undefined) {
        notifyPool(terminalId, {
          kind: action.resumed ? 'continue-not-sent' : 'unverified',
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
    return input && memberAvailability(input, pool, now).state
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
  if (!s) return
  const leaf = findLeaf(terminalId)!
  if (r.phase === 'idle' && (!(leaf.sessionId ?? leaf.resumeSessionId) || !livePoolProcess(leaf, getTerminalSpawnId(terminalId)))) return
  if ((r.phase === 'preparing' || r.phase === 'waiting-idle') &&
      (r.sessionId !== (leaf.sessionId ?? leaf.resumeSessionId) || r.spawnId !== getTerminalSpawnId(terminalId) ||
       (r.fromIdentity && r.fromIdentity !== memberIdentity(s.current)) ||
       r.fromAccount !== s.current)) {
    dropPoolPending(terminalId, 'outdated')
    usePoolRotationStore.getState().reset(terminalId, s.current)
    return
  }
  if (r.phase === 'waiting-idle' || (r.phase === 'preparing' && !s.currentBlockedUntil)) {
    const pool = poolById(r.poolId)!
    const stop = refreshSource(terminalId, r, pool, now)
    if (stop !== undefined) {
      stopAtSource(terminalId, r, pool, stop, now)
      return
    }
  }
  let action = decideRotation(s)
  // Only an eligible move off a live block may consume this evidence. Use
  // the normal hard-limit path, including its single-use reset wait.
  if (fixedLimits.has(terminalId) && (action.kind === 'queue' || action.kind === 'wait-reset')) {
    if (action.patch.trigger === 'blocked' && s.currentBlockedUntil && currentFixedLimit(terminalId, now)) {
      action = decideHardLimit(s, s.currentBlockedUntil)
    }
    fixedLimits.delete(terminalId)
  }
  apply(terminalId, action, s.current)
}

export function tickPoolRotations(): void {
  for (const id of Object.keys(usePoolRotationStore.getState().byId)) tickPane(id)
}

function onSwitchOutcome(p: PendingSwitch, outcome: SwitchOutcome): void {
  const store = usePoolRotationStore.getState()
  const now = Date.now()
  const from: MemberId = p.from ?? null
  if (p.joinPoolId) {
    // A provisional join has no rotation entry while its source is outside
    // the pool. Adopt only a proven cutoff, after the transfer gates passed.
    const hit = fixedLimits.get(p.terminalId)
    if (!hit || outcome.kind !== 'switched' || outcome.fresh || !currentFixedLimit(p.terminalId, now) ||
        hit.account !== from || hit.event.identity !== p.binding?.fromIdentity ||
        hit.event.sessionId !== p.sessionId || hit.event.spawnId !== p.spawnId) return
    fixedLimits.delete(p.terminalId)
    const joining = store.ensure(p.terminalId, p.joinPoolId, from, now)
    if (joining.phase !== 'idle' || joining.paused || joining.suppressedFor === from) return
    store.setPhase(p.terminalId, 'waiting-idle', { trigger: 'hard-limit', target: p.to ?? null, handoffs: 'none' })
  }
  const r = store.get(p.terminalId)
  if (r === undefined || r.phase !== 'waiting-idle') return
  switch (outcome.kind) {
    case 'held':
    case 'stale':
      return
    case 'switched':
      if (outcome.fresh) {
        // No conversation to resume, so nothing will report back.
        store.reset(p.terminalId, p.to ?? null)
        store.patch(p.terminalId, { lastSwitchedAt: now, leftAccounts: [...r.leftAccounts.filter((m) => m !== from), from] })
        notifyPool(p.terminalId, { kind: 'switched', from: nameOf(from), to: nameOf(p.to ?? null) }, r.reason)
        return
      }
      store.setPhase(p.terminalId, 'switching', {
        switchedAt: now,
        lastSwitchedAt: now,
        fromGeneration: p.generation,
        targetIdentity: p.binding?.toIdentity,
        sessionId: p.sessionId,
        spawnId: undefined,
        leftAccounts: p.joinPoolId ? r.leftAccounts : [...r.leftAccounts.filter((m) => m !== from), from]
      })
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
      if (outcome.reason === 'source-reset' || outcome.reason === 'outdated') {
        const pool = poolById(r.poolId)
        if (pool) stopAtSource(p.terminalId, r, pool, sourceVerdict(r, pool, now).stop ?? outcome.reason, now)
        else store.reset(p.terminalId)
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
        if (r.confirmedTarget !== undefined) break
        const pool = poolById(r.poolId)
        if (!pool) {
          store.reset(p.terminalId)
          return
        }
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
  store.patch(p.terminalId, { suppressedFor: from, suppressedUntil: suppressionEnd(r, from, now), lastError: error })
  notifyPool(p.terminalId, { kind: 'failed', error })
}

/** A hard limit: block the account for every pane and pool, then move this
 *  pane. Blocks are only written for pool members (the file is the pools'). */
function onLimit(e: AgentLimitEvent, active?: () => boolean): 'pending' | void {
  if (!poolInventoryReady()) return 'pending'
  const leaf = findLeaf(e.terminalId)
  if (!leaf || !livePoolProcess(leaf, e.spawnId) || !e.sessionId ||
      e.sessionId !== (leaf.sessionId ?? leaf.resumeSessionId)) return
  const now = Date.now()
  if (!Number.isFinite(e.atMs) || e.atMs <= 0 || e.atMs > now + 60_000) return
  const account: MemberId = leaf.accountId ?? null
  const key = accountUsageKey('claude-code', leaf.accountId)
  const status = useAgentAccountsStore.getState().statuses[key]
  if (!e.identity) return
  const pools = useAccountPoolStore.getState()
  const pooled = pools.pools.some((p) => p.provider === 'claude-code' && p.members.includes(account))
  // Only an actual pool pane waits for the pool inventory's status tick.
  // A fixed pick on a member account shares the event's local read.
  if (pooled && leaf.poolId && !status) return 'pending'
  if (status?.state !== 'connected' || status.identity !== e.identity) {
    if (active) void refreshClaudeEventLogin(leaf.accountId).then(() => {
      const live = findLeaf(e.terminalId)
      const refreshed = useAgentAccountsStore.getState().statuses[key]
      if (active() && live && live.accountId === leaf.accountId &&
          refreshed?.state === 'connected' && refreshed.identity === e.identity) onLimit(e)
    })
    return
  }
  const cached = useAccountUsageStore.getState().byAccount[key]
  const usage = cached?.identity === e.identity ? cached : undefined
  const window = usageWindow(usage, e.window === 'five-hour' ? 'fiveHour' : 'sevenDay', now)
  // A queued IPC event can arrive long after the failed turn. Its clock
  // belongs to that turn, never to the renderer's wake-up time.
  const sampledAt = window?.sampledAt ?? usage?.at
  const until = resolveLimitReset(e.reset, e.window, sampledAt !== undefined && sampledAt <= e.atMs ? window?.resetsAt : undefined, e.atMs)
  if (until <= now) return
  if (now - e.atMs <= 60_000) reportLimitAlert(leaf.accountId, e.window, e.identity, until)
  // Rust matched a Claude subscription StopFailure to this pane's own
  // active process. It can strand SubagentStart counts without matching
  // stops, including on manual switches and accounts outside any pool.
  const generation = getTerminalGeneration(e.terminalId)
  if (leaf.agentId === 'claude-code' && generation !== undefined) {
    useSubagentStore.getState().noteLimit(e.terminalId, generation, e.atMs)
  }
  const existing = pools.blocks[blockKey(account)]
  if (pooled && (existing === undefined || existing <= until)) {
    limitWindows.set(account, { until, identity: e.identity, window: e.window })
  }
  if (pooled && (existing === undefined || existing < until)) {
    void pools.setBlock(account, until, e.identity).catch((err) => console.warn('account pool block failed', err))
  }
  // The block that stays is the later one; this pane's cycle must carry the
  // same reset as the "blocked" cycle other ticks derive from it (one key).
  const blockedUntil = pooled && existing !== undefined && existing > until ? existing : until
  if ((lastWorkAt.get(e.terminalId) ?? 0) > e.atMs) return
  if (!leaf.unverifiedSession && (!leaf.poolId || usePendingSwitchStore.getState().byId[e.terminalId]?.joinPoolId === leaf.poolId)) {
    const previous = fixedLimits.get(e.terminalId)
    if (!previous || previous.event.atMs < e.atMs) fixedLimits.set(e.terminalId, { event: e, account, until, pooled })
    return
  }
  if (!pooled || !leaf.poolId || !poolById(leaf.poolId)?.members.includes(account)) return
  fixedLimits.delete(e.terminalId)
  const r = usePoolRotationStore.getState().ensure(e.terminalId, leaf.poolId, account, now)
  // Queued off a block while this pane still worked: its turn has now been
  // cut off too, so the continue prompt must say so (it is built at delivery).
  if ((r.phase === 'waiting-idle' || r.phase === 'waiting-reset') && r.fromAccount === account &&
      r.sessionId === e.sessionId) {
    // A replay of the failed turn may arrive after work resumed. Only a
    // later cut-off can give the same wait another continuation to send.
    if (r.continued && e.atMs <= (r.continuedAt ?? r.waitingSince ?? r.phaseAt)) return
    const key = limitCycleKey(account, blockedUntil)
    const pool = poolById(leaf.poolId)!
    const next: PoolRotation = { ...r, trigger: 'hard-limit', cycleKey: key, lastRotationCycle: key,
      limitUntil: blockedUntil, reason: blockReason(pool, account, blockedUntil),
      waitingSince: e.atMs, continued: false, continuedAt: undefined, handoffs: r.handoffs === 'written' ? 'written' : 'none' }
    const verdict = sourceVerdict(next, pool, now)
    if (verdict.stop !== undefined) stopAtSource(e.terminalId, next, pool, verdict.stop, now)
    else usePoolRotationStore.getState().patch(e.terminalId, { ...next, reason: verdict.reason })
    return
  }
  const s = snapshotFor(e.terminalId, r, now)
  if (s !== undefined) apply(e.terminalId, decideHardLimit({ ...s, currentBlockedUntil: blockedUntil }, blockedUntil), s.current, blockedUntil)
}

function switchNow(terminalId: string, expected?: MemberId): void {
  const r = usePoolRotationStore.getState().get(terminalId)
  if (r === undefined) return
  const s = snapshotFor(terminalId, r, Date.now())
  if (s === undefined) return
  if (expected !== undefined && s.next.account !== expected) {
    poolLog(terminalId, 'failed', { error: 'target-changed' })
    notifyPool(terminalId, { kind: 'failed', error: 'the selected destination changed, choose again' })
    return
  }
  const action = decideSwitchNow(s)
  if (action.kind === 'none' && s.next.account === undefined) {
    poolLog(terminalId, 'failed', { error: 'no-target' })
    notifyPool(terminalId, { kind: 'exhausted' })
  }
  apply(terminalId, action, s.current)
}

/** Usable target of a queued pool switch, checked right before the copy
 *  and again before the rebind. `unknown` counts (user decision). No pool or
 *  no rotation entry (pane left the pool, pool deleted, locked) = no pool
 *  move at all; a member the user skipped since is not a target either. The
 *  leaf's own `poolId` is the live truth: the rotation entry outlives a
 *  "Leave pool" until the next wrap-up tick drops it. */
function targetOk(p: PendingSwitch): boolean | SourceDrop {
  const r = usePoolRotationStore.getState().get(p.terminalId)
  const id = p.joinPoolId ?? p.poolId
  const pool = id && poolById(id)
  const leaf = findLeaf(p.terminalId)
  if (!pool || !leaf || leaf.poolId !== pool.id || !livePoolProcess(leaf, p.spawnId)) return false
  const to: MemberId = p.to ?? null
  if (!pool.members.includes(to) || leaf.agentId !== pool.provider || leaf.accountId !== p.from) return false
  if (!p.joinPoolId && (!r || r.poolId !== id || r.phase !== 'waiting-idle' || r.paused || r.target !== to ||
      (r.fromIdentity && r.fromIdentity !== memberIdentity(p.from ?? null)) ||
      r.skipped.includes(to) || !pool.members.includes(p.from ?? null))) return false
  if (!p.joinPoolId && r) {
    const stop = refreshSource(p.terminalId, r, pool, Date.now())
    if (stop !== undefined) return typeof stop === 'number' ? 'source-reset' : stop
  }
  const input = currentMemberLookup(pool)(to)
  return input !== undefined && memberAvailability(input, pool, Date.now()).state !== 'unavailable'
}

/** A pool switch off an account that hit its hard limit, or is blocked:
 *  its subagents died with the limit and its holds are bounded
 *  (`waiveHolds`). */
function limitedSwitch(p: PendingSwitch): boolean {
  if (p.source === 'user') {
    const hit = fixedLimits.get(p.terminalId)
    return !!hit && hit.event.spawnId === p.spawnId && hit.event.sessionId === p.sessionId &&
      hit.event.identity === p.binding?.fromIdentity && currentFixedLimit(p.terminalId, Date.now())
  }
  const trigger = usePoolRotationStore.getState().get(p.terminalId)?.trigger
  return isLimitedSwitch(trigger, useAccountPoolStore.getState().blocks[blockKey(p.from ?? null)], Date.now())
}

/** Mount once in App, beside `useAccountSwitchScheduler`. */
export function usePoolRotationRuntime(): void {
  useEffect(startPoolRotationRuntime, [])
}

export function startPoolRotationRuntime(): () => void {
  setPoolSwitchObserver(onSwitchOutcome)
  setPoolTargetCheck(targetOk)
  setPoolLimitedCheck(limitedSwitch)
  setSessionCopyObserver((terminalId, spawnId, from, to) => {
    const r = usePoolRotationStore.getState().get(terminalId)
    if (r?.phase === 'switching' && r.resumedAt !== undefined && r.spawnId === spawnId && r.sessionId === from)
      usePoolRotationStore.getState().patch(terminalId, { copiedSessionId: to })
  })
  usePoolRotationStore.getState().setHandlers({ switchNow })
  // Keep at most one event per active pane and window during startup.
  // Revalidate the live binding after the inventory arrives.
  let disposed = false
  const active = () => !disposed
  const deferred = new Map<string, { event: AgentLimitEvent, expires: number }>()
  function recordWork(id: string, at: number) {
    lastWorkAt.set(id, Math.max(at, lastWorkAt.get(id) ?? 0))
    if (at >= (fixedLimits.get(id)?.event.atMs ?? Infinity)) fixedLimits.delete(id)
  }
  const unlistenLimit = onAgentLimit((e) => {
    const key = `${e.terminalId}|${e.window}`
    if (disposed) return
    if (onLimit(e, active) === 'pending') deferred.set(key, { event: e, expires: Date.now() + 30_000 })
    else deferred.delete(key)
  })
  const unlistenSession = onAgentSession((e) => {
    if (!disposed && e.prompt && e.agentId === 'claude-code' && e.spawnId === getTerminalSpawnId(e.terminalId))
      recordWork(e.terminalId, e.atMs)
    const r = usePoolRotationStore.getState().get(e.terminalId)
    if (!r || !sessionResumed(r, getTerminalGeneration(e.terminalId)) || e.agentId !== 'claude-code' ||
        e.sessionId !== r.sessionId || !stillResumed(e.terminalId, { ...r, spawnId: e.spawnId })) return
    usePoolRotationStore.getState().patch(e.terminalId, { resumedAt: Date.now(), spawnId: e.spawnId })
    notifyPool(e.terminalId, { kind: 'switched', from: nameOf(r.fromAccount), to: nameOf(r.target) }, r.reason)
    tickPane(e.terminalId)
  })
  const timer = window.setInterval(() => {
    pruneFixedLimits()
    for (const [member, event] of limitWindows) if (event.until <= Date.now()) limitWindows.delete(member)
    for (const id of lastWorkAt.keys()) if (!useAgentStateStore.getState().byId[id]) lastWorkAt.delete(id)
    for (const [key, { event, expires }] of deferred) {
      if (Date.now() >= expires || onLimit(event, active) !== 'pending') deferred.delete(key)
    }
    tickPoolRotations()
  }, HOLD_RECHECK_MS)
  // Forget a cleared block immediately, even if a different pane hits
  // another limit before the next tick.
  const unsubscribeBlocks = useAccountPoolStore.subscribe((cur, prev) => {
    if (cur.blocks !== prev.blocks) pruneFixedLimits()
  })
  const unsubscribePanes = useAppStore.subscribe((cur, prev) => {
    if (cur.workspaces !== prev.workspaces) pruneFixedLimits()
  })
  const unsubscribe = useAgentStateStore.subscribe((cur, prev) => {
    for (const id in cur.byId) {
      const state = cur.byId[id]
      if (state === prev.byId[id] || state.state !== 'working') continue
      // The idle hook expires while the retry countdown still paints
      // activity. Only the main session's prompt proves a new turn here.
      if (fixedLimits.has(id) && getRemoteInput(id)?.retry) continue
      recordWork(id, state.sinceMs)
    }
    for (const id of Object.keys(usePoolRotationStore.getState().byId)) {
      if (cur.byId[id] === prev.byId[id]) continue
      const r = usePoolRotationStore.getState().get(id)
      const state = cur.byId[id]?.state
      // `blocked` alone is no work: a carried session opens with Claude's
      // "belongs to another account" dialog.
      if ((r?.phase === 'switching' && state === 'working') ||
          (r?.phase === 'waiting-idle' && r.trigger === 'hard-limit' && state === 'working' &&
            prev.byId[id]?.state !== 'working' && cur.byId[id].sinceMs >= (r.waitingSince ?? r.phaseAt))) {
        usePoolRotationStore.getState().patch(id, {
          continued: true, continuedAt: Math.max(r.continuedAt ?? 0, cur.byId[id].sinceMs)
        })
      }
      tickPane(id)
    }
  })
  return () => {
    disposed = true
    window.clearInterval(timer)
    unsubscribeBlocks()
    unsubscribePanes()
    fixedLimits.clear()
    limitWindows.clear()
    lastWorkAt.clear()
    unsubscribe()
    setPoolSwitchObserver(undefined)
    setPoolTargetCheck(undefined)
    setPoolLimitedCheck(undefined)
    setSessionCopyObserver(undefined)
    usePoolRotationStore.getState().setHandlers({ switchNow: undefined })
    void unlistenLimit.then((fn) => fn())
    void unlistenSession.then((fn) => fn())
  }
}
