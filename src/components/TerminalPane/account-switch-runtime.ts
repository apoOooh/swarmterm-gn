import { useEffect } from 'react'
import { requestSwitch, switchHold, type DropReason, type PendingSwitch, type SwitchSnapshot } from '@/lib/account-switch'
import { runSwitch, type SwitchDeps, type SwitchOutcome } from '@/lib/account-switch-runner'
import { readResumeAfterSwitch, resumeEnv } from '@/lib/account-switch-prefs'
import { collectLeaves } from '@/lib/layout-tree'
import { runningSubagents } from '@/lib/subagent-count'
import { DEFAULT_TEMPLATE_ID } from '@/lib/templates'
import { getKeyEventCount, getTerminalGeneration, getTerminalSpawnId, isTerminalMounted, paneHasPromptDraft, readScreenText } from '@/lib/terminal-registry'
import { answerOwnershipDialog } from '@/lib/account-ownership-answer'
import { devLog } from '@/lib/dev-log'
import { poolLog } from '@/tauri/diagnostics'
import { poolErrorClass } from '@/lib/pool-log'
import { HOLD_RECHECK_MS } from '@/lib/war-room-delivery'
import { onAgentSession, transferAgentSession } from '@/tauri/sessions'
import { writeTerminalChecked } from '@/tauri/terminal'
import { onAgentSubagent } from '@/tauri/agent-state'
import { useAgentStateStore } from '@/store/agent-state-store'
import { selectFocusedTerminalId, useAppStore } from '@/store/app-store'
import { useNotificationCenterStore } from '@/store/notification-center-store'
import { usePendingSwitchStore } from '@/store/pending-switch-store'
import { useSubagentStore } from '@/store/subagent-store'
import { useTerminalTitleStore } from '@/store/terminal-title-store'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'

/**
 * App side of subscription switches (SWA-110): the stores, the session copy
 * and the bell behind `lib/account-switch-runner`. A pick in the pane menu
 * always goes through the queue; an idle pane is simply switched on the
 * immediate tick, so the direct and the queued switch are one path.
 */

function findPane(terminalId: string) {
  for (const w of useAppStore.getState().workspaces) {
    const leaf = collectLeaves(w.layout).find((l) => l.terminalId === terminalId)
    if (leaf) return leaf
  }
  return undefined
}

function snapshot(terminalId: string): SwitchSnapshot {
  const typing = useTerminalTypingStore.getState()
  const agent = useAgentStateStore.getState().byId[terminalId]
  return {
    agentState: agent?.state,
    agentSinceMs: agent?.sinceMs,
    focused: selectFocusedTerminalId(useAppStore.getState()) === terminalId,
    lastKeyAt: typing.lastKeyAt[terminalId],
    dirty: typing.dirty[terminalId] ?? false,
    draft: paneHasPromptDraft(terminalId),
    subagents: runningSubagents(useSubagentStore.getState().byId[terminalId], getTerminalGeneration(terminalId), Date.now()),
    mounted: isTerminalMounted(terminalId)
  }
}

const notify = (terminalId: string, title: string): void =>
  useNotificationCenterStore.getState().add({
    kind: 'backend',
    terminalId,
    title,
    detail: useTerminalTitleStore.getState().titles[terminalId] ?? '',
    at: Date.now()
  })

export const accountSwitchDeps: SwitchDeps = {
  now: () => Date.now(),
  pane: (terminalId) => {
    const leaf = findPane(terminalId)
    if (!leaf) return undefined
    return {
      leafId: leaf.id,
      agentId: leaf.agentId ?? DEFAULT_TEMPLATE_ID,
      sessionId: leaf.sessionId ?? leaf.resumeSessionId,
      accountId: leaf.accountId,
      generation: getTerminalGeneration(terminalId)
    }
  },
  snapshot,
  current: (p) => usePendingSwitchStore.getState().byId[p.terminalId] === p,
  transfer: transferAgentSession,
  apply: (p, carried) => {
    // The env must be in place before the leaf changes: the pane's respawn
    // effect runs on that change and takes it.
    const env = resumeEnv(readResumeAfterSwitch(window.localStorage), p.agentId, carried)
    usePendingSwitchStore.getState().setRespawnEnv(p.terminalId, env)
    const fromGeneration = getTerminalGeneration(p.terminalId)
    useAppStore.getState().setPaneAccount(p.leafId, p.to, carried)
    // Same opt-out as the resume thresholds: "ask" leaves every question to the user.
    if (env !== undefined) void answerOwnership(p.terminalId, fromGeneration, p.sessionId)
  },
  targetOk: (p) => poolTargetCheck?.(p) ?? true,
  limited: (p) => poolLimitedCheck?.(p) ?? false,
  boundWaived: (p, hold) => {
    if (boundLogged.has(p)) return
    boundLogged.add(p)
    poolLog(p.terminalId, 'bound-reached', { hold })
  }
}

/** SWA-123 follow-up: the pool runtime says whether a pool switch leaves a
 *  hard-limited or blocked account (`waiveHolds`); unset = never. */
let poolLimitedCheck: ((p: PendingSwitch) => boolean) | undefined

/** Is this queued pool switch limited (`waiveHolds`)? For the pool chip. */
export function isPoolSwitchLimited(p: PendingSwitch): boolean {
  return p.source === 'pool' && (poolLimitedCheck?.(p) ?? false)
}

export function setPoolLimitedCheck(fn: ((p: PendingSwitch) => boolean) | undefined): void {
  poolLimitedCheck = fn
}

/** Pool switches whose bound was already logged. */
const boundLogged = new WeakSet<PendingSwitch>()

/** SWA-114: the pool rotation runtime decides whether a pool target is
 *  still usable (it owns the pool lookup); unset = always. */
let poolTargetCheck: ((p: PendingSwitch) => boolean) | undefined

export function setPoolTargetCheck(fn: ((p: PendingSwitch) => boolean) | undefined): void {
  poolTargetCheck = fn
}

function answerOwnership(terminalId: string, fromGeneration: number | undefined, sessionId: string): Promise<void> {
  return answerOwnershipDialog(fromGeneration, sessionId, {
    generation: () => getTerminalGeneration(terminalId),
    spawnId: () => getTerminalSpawnId(terminalId),
    sessionId: () => {
      const leaf = findPane(terminalId)
      return leaf?.sessionId ?? leaf?.resumeSessionId
    },
    busy: () => {
      const state = useAgentStateStore.getState().byId[terminalId]?.state
      return state === 'working' || state === 'blocked'
    },
    inputRev: () => getKeyEventCount(terminalId),
    screen: () => readScreenText(terminalId),
    write: (spawnId, data) => writeTerminalChecked(terminalId, spawnId, data),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: Date.now
  }).then((outcome) => devLog('account-switch.ownership', { terminalId, fromGeneration, ...outcome }))
}

/** Drops nobody needs to hear about: the pane is gone or already there. */
const QUIET_DROPS: ReadonlySet<DropReason> = new Set(['closed', 'done', 'cancelled'])

const DROP_COPY: Record<DropReason, string> = {
  closed: '',
  done: '',
  'agent-changed': 'the pane now runs another agent',
  'session-changed': 'the pane now runs another conversation',
  restarted: 'the pane was restarted',
  'account-changed': 'the subscription was changed meanwhile',
  'target-unavailable': 'the target account is no longer available',
  cancelled: ''
}

const running = new Set<string>()

/** SWA-111: the pool rotation runtime hears every outcome of a pool switch
 *  (and owns its wording); the generic bell copy below is for user picks. */
type PoolSwitchObserver = (p: PendingSwitch, outcome: SwitchOutcome) => void
let poolObserver: PoolSwitchObserver | undefined

export function setPoolSwitchObserver(fn: PoolSwitchObserver | undefined): void {
  poolObserver = fn
}

function settle(p: PendingSwitch, outcome: SwitchOutcome): void {
  const store = usePendingSwitchStore.getState()
  // A pick during the copy replaced or cancelled this switch: its outcome is stale.
  if (store.byId[p.terminalId] !== p) return
  if (p.source === 'pool' && poolObserver !== undefined) {
    logPoolOutcome(p, outcome, store.hold[p.terminalId] ?? null)
    if (outcome.kind === 'held') store.setHold(p.terminalId, outcome.hold)
    else if (outcome.kind === 'failed') store.fail(p.terminalId, outcome.error)
    else if (outcome.kind !== 'stale') store.drop(p.terminalId)
    poolObserver(p, outcome)
    return
  }
  switch (outcome.kind) {
    case 'switched':
      store.drop(p.terminalId)
      return
    case 'held':
      store.setHold(p.terminalId, outcome.hold)
      return
    case 'dropped':
      store.drop(p.terminalId)
      if (!QUIET_DROPS.has(outcome.reason)) notify(p.terminalId, `Queued subscription switch cancelled: ${DROP_COPY[outcome.reason]}.`)
      return
    case 'failed':
      store.fail(p.terminalId, outcome.error)
      notify(p.terminalId, `Could not move the session to the other subscription: ${outcome.error}`)
      return
    case 'stale':
      return
  }
}

/** Release-build trail of a pool switch (diagnostics/pool-rotation.log):
 *  hold CHANGES only, so the 2 s recheck does not flood it. */
function logPoolOutcome(p: PendingSwitch, outcome: SwitchOutcome, prevHold: string | null): void {
  switch (outcome.kind) {
    case 'held':
      if (outcome.hold !== prevHold) poolLog(p.terminalId, 'held', { hold: outcome.hold })
      return
    case 'switched':
      poolLog(p.terminalId, 'switched', { waitedS: Math.round((Date.now() - p.queuedAt) / 1000) })
      return
    case 'dropped':
      poolLog(p.terminalId, 'dropped', { reason: outcome.reason })
      return
    case 'failed':
      poolLog(p.terminalId, 'failed', { error: poolErrorClass(outcome.error) })
      return
    case 'stale':
      return
  }
}

async function attempt(p: PendingSwitch): Promise<void> {
  if (running.has(p.terminalId)) return
  running.add(p.terminalId)
  try {
    settle(p, await runSwitch(p, accountSwitchDeps))
  } finally {
    running.delete(p.terminalId)
  }
  // A pick during this attempt queued a new switch; it was skipped while we
  // held the pane, so try it now rather than a recheck interval later.
  const next = usePendingSwitchStore.getState().byId[p.terminalId]
  if (next !== undefined && next !== p) void attempt(next)
}

export function tickAccountSwitches(): void {
  for (const p of Object.values(usePendingSwitchStore.getState().byId)) void attempt(p)
}

/**
 * A pick in a pane's subscription menu. Panes without a conversation to carry
 * (plain shells, agents without resumable sessions, a fresh pane) just
 * restart on the new subscription, as before.
 */
export function requestAccountSwitch(terminalId: string, to: string | undefined, remote?: PendingSwitch['remote']): void {
  const leaf = findPane(terminalId)
  if (!leaf) return
  const store = usePendingSwitchStore.getState()
  const agentId = leaf.agentId ?? DEFAULT_TEMPLATE_ID
  const sessionId = leaf.sessionId ?? leaf.resumeSessionId
  const pending = store.byId[terminalId]
  if (!sessionId || (agentId !== 'claude-code' && agentId !== 'codex')) {
    if (pending) store.drop(terminalId)
    store.dismissError(terminalId)
    store.setRespawnEnv(terminalId, undefined)
    useAppStore.getState().setPaneAccount(leaf.id, to)
    return
  }
  const hold = switchHold(snapshot(terminalId), Date.now())
  const request = requestSwitch({ current: leaf.accountId, to, pending, hold })
  if (request.kind === 'noop') return
  if (request.kind === 'cancel') {
    cancelAccountSwitch(terminalId)
    return
  }
  store.queue(
    {
      terminalId,
      leafId: leaf.id,
      agentId,
      sessionId,
      generation: getTerminalGeneration(terminalId),
      from: leaf.accountId,
      to,
      source: 'user',
      remote,
      queuedAt: Date.now()
    },
    hold
  )
  tickAccountSwitches()
}

/**
 * SWA-111: a rotation queued by the account pool. Same queue and runner as
 * a pick (never a second path), but never forced and never replacing a
 * switch the user queued; a later user pick replaces it as usual. Returns
 * whether it was queued.
 */
export function requestPoolSwitch(terminalId: string, to: string | undefined, continuePrompt?: string): boolean {
  const leaf = findPane(terminalId)
  if (!leaf) return false
  const agentId = leaf.agentId ?? DEFAULT_TEMPLATE_ID
  const sessionId = leaf.sessionId ?? leaf.resumeSessionId
  if (agentId !== 'claude-code' || !sessionId) return false
  const store = usePendingSwitchStore.getState()
  const pending = store.byId[terminalId]
  if (pending !== undefined && pending.source === 'user') return false
  if (leaf.accountId === to) return false
  store.queue(
    {
      terminalId,
      leafId: leaf.id,
      agentId,
      sessionId,
      generation: getTerminalGeneration(terminalId),
      from: leaf.accountId,
      to,
      source: 'pool',
      continuePrompt,
      queuedAt: Date.now()
    },
    switchHold(snapshot(terminalId), Date.now())
  )
  poolLog(terminalId, 'queued', { hold: usePendingSwitchStore.getState().hold[terminalId] ?? null })
  tickAccountSwitches()
  return true
}

/** The user cancels the queued switch. A pool switch must also end its
 *  rotation cycle, or the pool would queue the same move again on its next
 *  tick: the observer hears it like any other outcome (one path). An attempt
 *  in flight settles as stale (`settle` sees the switch gone). */
export function cancelAccountSwitch(terminalId: string): void {
  const store = usePendingSwitchStore.getState()
  const p = store.byId[terminalId]
  store.drop(terminalId)
  if (p?.source === 'pool') {
    poolLog(terminalId, 'dropped', { reason: 'cancelled' })
    poolObserver?.(p, { kind: 'dropped', reason: 'cancelled' })
  }
}

/** "Switch now" on a subagent or draft hold: the user accepts that running
 *  subagents end and unsent text is lost, or knows the hold is stale (a
 *  SubagentStop that never came, a hint read as a draft). */
export function switchNowForced(terminalId: string): void {
  const store = usePendingSwitchStore.getState()
  const p = store.byId[terminalId]
  if (p === undefined) return
  store.queue({ ...p, force: true }, store.hold[terminalId] ?? null)
  tickAccountSwitches()
}

// A phone may override exactly the hold displayed when it confirmed the
// existing manual pick. Do not use the wider desktop force flag.
export function confirmRemoteSwitch(p: PendingSwitch, remote: NonNullable<PendingSwitch['remote']>): boolean {
  const store = usePendingSwitchStore.getState()
  if (store.byId[p.terminalId] !== p || p.source !== 'user' || p.force ||
      !remote.allowHold || store.hold[p.terminalId] !== remote.allowHold ||
      (p.remote && !p.remote.authorized()) || !remote.authorized()) return false
  store.queue({ ...p, remote }, remote.allowHold)
  tickAccountSwitches()
  return true
}

/** Mount once in App: subagent edges in, and a re-check of every queued
 *  switch on a short timer and whenever an agent changes state. */
export function useAccountSwitchScheduler(): void {
  useEffect(() => {
    const unlisten = onAgentSubagent((e) => {
      const generation = getTerminalGeneration(e.terminalId)
      if (generation === undefined) return
      useSubagentStore.getState().note(e.terminalId, { generation, edge: e.edge }, e.atMs)
    })
    // Release a queued pick as soon as the last agent stops or the pane
    // reports a verified hard limit. Both transfer gates still apply.
    const unsubscribeSubagents = useSubagentStore.subscribe((cur, prev) => {
      for (const p of Object.values(usePendingSwitchStore.getState().byId)) {
        if (cur.byId[p.terminalId] !== prev.byId[p.terminalId]) void attempt(p)
      }
    })
    // Only a different session ends the old one's subagents (subagent-store).
    const unlistenSession = onAgentSession((e) => useSubagentStore.getState().noteSession(e.terminalId, e.sessionId))
    const timer = window.setInterval(tickAccountSwitches, HOLD_RECHECK_MS)
    // Only state changes of panes with a queued switch re-run the gate (it
    // reads the screen for a draft); everything else waits for the timer.
    const unsubscribe = useAgentStateStore.subscribe((cur, prev) => {
      for (const p of Object.values(usePendingSwitchStore.getState().byId)) {
        if (cur.byId[p.terminalId] !== prev.byId[p.terminalId]) void attempt(p)
      }
    })
    return () => {
      window.clearInterval(timer)
      unsubscribe()
      unsubscribeSubagents()
      void unlisten.then((fn) => fn())
      void unlistenSession.then((fn) => fn())
    }
  }, [])
}
