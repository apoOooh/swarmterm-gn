import { useEffect } from 'react'
import { deliverHandoffBrief } from '@/lib/handoff-delivery'
import { collectLeaves, type LeafNode } from '@/lib/layout-tree'
import { playChime } from '@/lib/notification-sound'
import { rotationAlerts, rotationEntry, rotationTitle, type RotationEvent } from '@/lib/pool-notify'
import type { MemberId, PoolRotation } from '@/lib/pool-rotation'
import { continuePromptFor } from '@/lib/pool-continue'
import { UNKNOWN_RECHECK_MS, adoptWaits, decideOnDue, dueGate, isDue, waitEnd } from '@/lib/pool-wait'
import { deletePoolWait, readPoolWaits, savePoolWait, type PoolWaitEntry } from '@/lib/pool-wait-storage'
import { getTerminalGeneration } from '@/lib/terminal-registry'
import { onAgentSession } from '@/tauri/sessions'
import { sendSystemNotification } from '@/tauri/notification'
import { currentMemberLookup, useAccountPoolStore } from '@/store/account-pool-store'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useAppStore } from '@/store/app-store'
import { useNotificationCenterStore } from '@/store/notification-center-store'
import { useNotificationPrefStore } from '@/store/notification-pref-store'
import { usePoolRotationStore } from '@/store/pool-rotation-store'
import { useTerminalTitleStore } from '@/store/terminal-title-store'

/**
 * Account pool reset wait (SWA-115): the runtime behind the rotation
 * phase `waiting-reset`. SWA-114 enters it when no member is free; this
 * computes the end, persists it by session id, and acts when the wall clock
 * passes it. A 30 s tick plus visibility/focus checks — never one long
 * setTimeout, which a sleeping machine would fire late or not at all.
 *
 * Coupling only through the rotation store: a free different member is
 * handed to SWA-114 as `waiting-idle` + `target` (it queues the switch);
 * the same account free again gets one fixed continue prompt from here.
 */

const TICK_MS = 30_000

function allLeaves(): LeafNode[] {
  return useAppStore.getState().workspaces.flatMap((w) => collectLeaves(w.layout))
}

function findPane(terminalId: string): LeafNode | undefined {
  return allLeaves().find((l) => l.terminalId === terminalId)
}

const accountOf = (leaf: LeafNode | undefined, r: PoolRotation): MemberId => (leaf ? leaf.accountId ?? null : r.fromAccount)

function usableHandoff(r: PoolRotation): string | undefined {
  return r.handoffDir !== undefined && r.handoffs === 'written' ? r.handoffDir : undefined
}

function notify(terminalId: string, e: RotationEvent, alert = true): void {
  const detail = useTerminalTitleStore.getState().titles[terminalId] ?? ''
  useNotificationCenterStore.getState().add(rotationEntry(terminalId, detail, e, Date.now()))
  if (!alert) return
  const prefs = useNotificationPrefStore.getState().prefs
  if (!rotationAlerts(prefs, e)) return
  if (prefs.sound) playChime('attention')
  // Same split as the agent watch: a banner only when the window is not in front.
  if (prefs.system && !document.hasFocus()) void sendSystemNotification({ title: rotationTitle(e), body: detail })
}

function storage(): Storage | undefined {
  try {
    return window.localStorage
  } catch {
    return undefined
  }
}

export function startPoolWaitRuntime(): () => void {
  const startedAt = Date.now()
  const store = usePoolRotationStore
  const ls = storage()
  /** Persisted waits from before this start, not yet matched to a pane. */
  const pending = new Map<string, PoolWaitEntry>(ls ? Object.entries(readPoolWaits(ls, startedAt)) : [])
  /** terminalId → session id its wait is persisted under. */
  const persistedAs = new Map<string, string>()
  /** Adopted after a restart → adopted at (the due gate waits for the resumed session). */
  const adoptedAt = new Map<string, number>()
  const sessionSeen = new Set<string>()
  /** Last time each pane started working; a wait skips its prompt if this is newer. */
  const lastWorkAt = new Map<string, number>()
  const inFlight = new Set<string>()
  const deliveries = new Map<string, () => void>()
  /** Adoption re-enters a wait the user already heard about: no second "used up". */
  const quiet = new Set<string>()

  const persist = (terminalId: string, r: PoolRotation): void => {
    const leaf = findPane(terminalId)
    const sessionId = leaf?.sessionId ?? leaf?.resumeSessionId ?? r.sessionId
    if (!ls || sessionId === undefined || r.resumeAt === undefined) return
    const now = Date.now()
    const old = persistedAs.get(terminalId)
    if (old !== undefined && old !== sessionId) deletePoolWait(ls, old, now)
    const handoffDir = usableHandoff(r)
    savePoolWait(ls, {
      sessionId,
      poolId: r.poolId,
      fromAccount: r.fromAccount,
      resumeAt: r.resumeAt,
      waitingSince: r.waitingSince ?? now,
      hardLimit: r.trigger === 'hard-limit',
      mode: r.waitMode ?? 'resume',
      ...(handoffDir !== undefined ? { handoffDir } : {}),
      ...(r.handoffs !== undefined ? { handoffs: r.handoffs } : {})
    }, now)
    persistedAs.set(terminalId, sessionId)
  }

  const unpersist = (terminalId: string): void => {
    const sessionId = persistedAs.get(terminalId)
    persistedAs.delete(terminalId)
    if (ls && sessionId !== undefined) deletePoolWait(ls, sessionId, Date.now())
  }

  const onEnter = (terminalId: string): void => {
    const r = store.getState().get(terminalId)
    if (r === undefined) return
    const now = Date.now()
    const pool = useAccountPoolStore.getState().pools.find((p) => p.id === r.poolId)
    const patch: Partial<PoolRotation> = {}
    if (r.waitingSince === undefined) patch.waitingSince = now
    if (r.waitMode === undefined) patch.waitMode = pool?.whenExhausted ?? 'resume'
    let known = r.resumeAt !== undefined
    if (r.resumeAt === undefined) {
      // An unknown pool (deleted meanwhile) has no times: re-check, the due
      // path then ends the wait.
      const end = pool ? waitEnd(pool, accountOf(findPane(terminalId), r), currentMemberLookup(pool), now, r) : { resumeAt: now + UNKNOWN_RECHECK_MS, known: false }
      patch.resumeAt = end.resumeAt
      known = end.known
    }
    if (Object.keys(patch).length > 0) store.getState().patch(terminalId, patch)
    const next = store.getState().get(terminalId) ?? r
    persist(terminalId, next)
    if (!quiet.has(terminalId)) notify(terminalId, { kind: 'exhausted', resumeAt: known ? next.resumeAt : undefined })
  }

  const onLeave = (terminalId: string): void => {
    unpersist(terminalId)
    adoptedAt.delete(terminalId)
    const cancel = deliveries.get(terminalId)
    deliveries.delete(terminalId)
    cancel?.()
  }

  const finishResume = (terminalId: string, e: RotationEvent, alert = true): void => {
    deliveries.delete(terminalId)
    if (store.getState().get(terminalId)?.phase === 'waiting-reset') store.getState().reset(terminalId)
    notify(terminalId, e, alert)
  }

  const handleDue = async (terminalId: string): Promise<void> => {
    inFlight.add(terminalId)
    try {
      const first = store.getState().get(terminalId)
      if (first === undefined) return
      // Login state is read on demand; a stale `expired` would hide a member.
      await useAccountPoolStore.getState().refreshPoolStatuses(first.poolId).catch(() => {})
      const r = store.getState().get(terminalId)
      const now = Date.now()
      if (r === undefined || r.phase !== 'waiting-reset' || !isDue(r, now)) return
      const pool = useAccountPoolStore.getState().pools.find((p) => p.id === r.poolId)
      const leaf = findPane(terminalId)
      if (pool === undefined || leaf === undefined || leaf.poolId !== r.poolId) {
        // The pool was deleted or the pane left it: nothing to wait for.
        store.getState().reset(terminalId)
        return
      }
      const decision = decideOnDue({
        pool,
        current: accountOf(leaf, r),
        lookup: currentMemberLookup(pool),
        now,
        rotation: r,
        workingSince: lastWorkAt.get(terminalId),
        waitingSince: r.waitingSince ?? r.phaseAt
      })
      if (decision.kind === 'reschedule') {
        store.getState().patch(terminalId, { resumeAt: decision.resumeAt })
        persist(terminalId, { ...r, resumeAt: decision.resumeAt })
        return
      }
      if (decision.kind === 'skip-working') {
        // It continued on its own (autoContinueAtUsageLimit or the user):
        // record it, but nothing to chime about.
        finishResume(terminalId, { kind: 'resumed' }, false)
        return
      }
      // Paused rotation (SWA-116) never moves the pane to another account.
      if ((r.waitMode ?? pool.whenExhausted) === 'notify' || (r.paused && decision.kind === 'switch')) {
        finishResume(terminalId, { kind: 'available' })
        return
      }
      if (decision.kind === 'switch') {
        store.getState().setPhase(terminalId, 'waiting-idle', { target: decision.target })
        return
      }
      // continue-same: the persisted entry goes first so a restart during
      // the delivery cannot send the prompt a second time.
      unpersist(terminalId)
      // Same rules as after a switch: a pane parked without open work (moved
      // off a block while idle) just runs on until the user types.
      const prompt = continuePromptFor({ trigger: r.trigger, handoffs: r.handoffs, handoffDir: usableHandoff(r) }, 'reset')
      if (prompt === undefined) {
        finishResume(terminalId, { kind: 'resumed' }, false)
        return
      }
      const cancel = deliverHandoffBrief(terminalId, getTerminalGeneration(terminalId), prompt, {
        held: () => {},
        delivered: () => finishResume(terminalId, { kind: 'resumed' }),
        pasted: (reason) => finishResume(terminalId, { kind: 'resume-failed', error: `the prompt is in the input box, Enter was withheld: ${reason}` }),
        failed: (error) => finishResume(terminalId, { kind: 'resume-failed', error })
      })
      if (store.getState().get(terminalId)?.phase === 'waiting-reset') deliveries.set(terminalId, cancel)
    } finally {
      inFlight.delete(terminalId)
    }
  }

  const adoptPass = (): void => {
    if (pending.size === 0) return
    const now = Date.now()
    const plan = adoptWaits([...pending.values()], allLeaves(), now, startedAt)
    for (const sessionId of plan.drop) {
      pending.delete(sessionId)
      if (ls) deletePoolWait(ls, sessionId, now)
    }
    for (const { terminalId, entry } of plan.adopt) {
      pending.delete(entry.sessionId)
      const s = store.getState()
      const r = s.ensure(terminalId, entry.poolId, entry.fromAccount, now)
      if (r.phase === 'waiting-reset') continue
      if (r.phase !== 'idle') {
        // The pane is already in another cycle: the stored wait is stale.
        if (ls) deletePoolWait(ls, entry.sessionId, now)
        continue
      }
      quiet.add(terminalId)
      adoptedAt.set(terminalId, now)
      s.setPhase(terminalId, 'waiting-reset', {
        sessionId: entry.sessionId,
        fromAccount: entry.fromAccount,
        trigger: entry.hardLimit ? ('hard-limit' as const) : ('blocked' as const),
        resumeAt: entry.resumeAt,
        waitingSince: entry.waitingSince,
        waitMode: entry.mode,
        ...(entry.handoffDir !== undefined ? { handoffDir: entry.handoffDir } : {}),
        // An entry from before `handoffs` was stored: a dir means written.
        handoffs: entry.handoffs ?? (entry.handoffDir !== undefined ? ('written' as const) : undefined)
      }, now)
      quiet.delete(terminalId)
    }
  }

  const tick = (): void => {
    adoptPass()
    const now = Date.now()
    for (const [terminalId, r] of Object.entries(store.getState().byId)) {
      if (r.phase !== 'waiting-reset' || inFlight.has(terminalId) || deliveries.has(terminalId)) continue
      if (!isDue(r, now)) {
        // Keep the stored key on the pane's current session (a /clear or a
        // resume id that turned into the live one).
        const leaf = findPane(terminalId)
        const live = leaf?.sessionId ?? leaf?.resumeSessionId
        if (live !== undefined && live !== persistedAs.get(terminalId)) persist(terminalId, r)
        continue
      }
      const at = adoptedAt.get(terminalId)
      const gate = dueGate({
        adopted: at !== undefined,
        sessionSeen: sessionSeen.has(terminalId),
        agentState: useAgentStateStore.getState().byId[terminalId]?.state,
        adoptedForMs: at === undefined ? undefined : now - at
      })
      if (gate) void handleDue(terminalId)
    }
  }

  const unsubRotation = store.subscribe((cur, prev) => {
    if (cur.byId === prev.byId) return
    for (const [id, r] of Object.entries(cur.byId)) {
      if (r.phase === 'waiting-reset' && prev.byId[id]?.phase !== 'waiting-reset') onEnter(id)
    }
    for (const [id, r] of Object.entries(prev.byId)) {
      if (r.phase === 'waiting-reset' && cur.byId[id]?.phase !== 'waiting-reset') onLeave(id)
    }
  })

  const unsubAgent = useAgentStateStore.subscribe((cur, prev) => {
    if (cur.byId === prev.byId) return
    let adoptedSettled = false
    for (const [id, a] of Object.entries(cur.byId)) {
      const was = prev.byId[id]?.state
      if (was === a.state) continue
      // Blocked counts too: a permission prompt means the agent took up work.
      if ((a.state === 'working' || a.state === 'blocked') && was !== 'working' && was !== 'blocked') lastWorkAt.set(id, a.sinceMs)
      if (a.state === 'idle' && adoptedAt.has(id)) adoptedSettled = true
    }
    // A missed reset waits for the adopted pane to settle idle; check at once.
    if (adoptedSettled) tick()
  })

  const unsubApp = useAppStore.subscribe((cur, prev) => {
    if (cur.workspaces !== prev.workspaces && pending.size > 0) adoptPass()
  })

  let unlistenSession: (() => void) | undefined
  let disposed = false
  void onAgentSession((e) => {
    sessionSeen.add(e.terminalId)
    if (adoptedAt.has(e.terminalId)) tick()
  }).then((un) => {
    if (disposed) un()
    else unlistenSession = un
  }).catch(() => {})

  store.getState().setHandlers({
    cancelWait: (terminalId) => {
      const r = store.getState().get(terminalId)
      if (r?.phase !== 'waiting-reset') return
      // Leaving the phase removes the stored entry and any pending prompt (onLeave).
      store.getState().reset(terminalId)
      // The block or full window that started the wait is still there: without
      // this the next tick would start the same wait again (and say "used up"
      // twice). SWA-114's upkeep lifts it once the account is free again, the
      // pane runs elsewhere, or this wait's reset time passed with no live
      // block (an account without usage samples never reads free).
      store.getState().patch(terminalId, { suppressedFor: accountOf(findPane(terminalId), r), suppressedUntil: r.resumeAt })
    }
  })

  // Waits already in the store (a runtime remount) need their bookkeeping.
  for (const [id, r] of Object.entries(store.getState().byId)) if (r.phase === 'waiting-reset') persist(id, r)

  const interval = window.setInterval(tick, TICK_MS)
  const onVisible = (): void => {
    if (document.visibilityState === 'visible') tick()
  }
  document.addEventListener('visibilitychange', onVisible)
  window.addEventListener('focus', tick)
  tick()

  return () => {
    disposed = true
    window.clearInterval(interval)
    document.removeEventListener('visibilitychange', onVisible)
    window.removeEventListener('focus', tick)
    unsubRotation()
    unsubAgent()
    unsubApp()
    unlistenSession?.()
    for (const cancel of deliveries.values()) cancel()
    deliveries.clear()
    store.getState().setHandlers({ cancelWait: undefined })
  }
}

/** Mounted once in App.tsx. */
export function usePoolWaitRuntime(): void {
  useEffect(() => startPoolWaitRuntime(), [])
}
