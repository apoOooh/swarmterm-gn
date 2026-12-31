import { useEffect } from 'react'
import { deliverHandoffBrief } from '@/lib/handoff-delivery'
import { collectLeaves, type LeafNode } from '@/lib/layout-tree'
import { playChime } from '@/lib/notification-sound'
import { rotationAlerts, rotationEntry, rotationTitle, type RotationEvent } from '@/lib/pool-notify'
import type { MemberId, PoolRotation } from '@/lib/pool-rotation'
import { verifiedContinuePrompt } from '@/lib/pool-continue'
import { RESET_GRACE_MS, UNKNOWN_RECHECK_MS, adoptWaits, decideOnDue, dueGate, isDue, waitEnd } from '@/lib/pool-wait'
import { deletePoolWait, poolWaitKey, readPoolWaits, savePoolWait, type PoolWaitEntry } from '@/lib/pool-wait-storage'
import { getTerminalGeneration, getTerminalSpawnId } from '@/lib/terminal-registry'
import { canContinue, livePoolProcess, memberIdentity, nativeRetry, poolById, poolInventoryReady, suppressionEnd } from './pool-runtime-binding'
import { onAgentSession } from '@/tauri/sessions'
import { reportPoolAlert } from '@/lib/pool-alerts'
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
 * computes the end, persists it per pane and session, and acts when the wall clock
 * passes it. A 30 s tick plus visibility/focus checks — never one long
 * setTimeout, which a sleeping machine would fire late or not at all.
 *
 * Coupling only through the rotation store: a free different member is
 * handed to SWA-114 as `waiting-idle` + `target` (it queues the switch);
 * the same account free again gets one fixed continue prompt from here.
 */

const TICK_MS = 30_000

function allLeaves() {
  return useAppStore.getState().workspaces.flatMap((w) => collectLeaves(w.layout).map(leaf => ({
    ...leaf, workspaceId: w.savedId, paneOwner: leaf.uploadOwner ?? leaf.id
  })))
}

function findPane(terminalId: string) {
  return allLeaves().find((l) => l.terminalId === terminalId)
}

const accountOf = (leaf: LeafNode | undefined, r: PoolRotation): MemberId => (leaf ? leaf.accountId ?? null : r.fromAccount)

/** A wait belongs to the conversation and profile that stalled. A /clear,
 *  a new agent or a profile change must never inherit its prompt. */
function matchesWait(leaf: LeafNode | undefined, r: PoolRotation): leaf is LeafNode {
  return !!leaf && leaf.poolId === r.poolId && leaf.agentId === 'claude-code' &&
    (leaf.accountId ?? null) === r.fromAccount && !!r.sessionId &&
    (leaf.sessionId ?? leaf.resumeSessionId) === r.sessionId
}

function usableHandoff(r: PoolRotation): string | undefined {
  return r.handoffDir !== undefined && r.handoffs === 'written' ? r.handoffDir : undefined
}

function notify(terminalId: string, e: RotationEvent, alert = true): void {
  const detail = useTerminalTitleStore.getState().titles[terminalId] ?? ''
  useNotificationCenterStore.getState().add(rotationEntry(terminalId, detail, e, Date.now()))
  reportPoolAlert(terminalId, alert ? e : undefined)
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
  /** terminalId → storage key for this pane's wait or suppression. */
  const persistedAs = new Map<string, string>()
  /** Adopted after a restart → adopted at (the due gate waits for the resumed session). */
  const adoptedAt = new Map<string, number>()
  const priorSpawn = new Map<string, string>()
  const sessionSeen = new Map<string, { sessionId: string; spawnId: string }>()
  /** Last time each pane started working; a wait skips its prompt if this is newer. */
  const lastWorkAt = new Map<string, number>()
  const inFlight = new Set<string>()
  type Delivery = { cancel: () => void; valid: () => boolean; started: boolean }
  const deliveries = new Map<string, Delivery>()
  /** Adoption re-enters a wait the user already heard about: no second "used up". */
  const quiet = new Set<string>()

  const save = (terminalId: string, entry: PoolWaitEntry): void => {
    if (!ls) return
    const key = poolWaitKey(entry)
    const previous = persistedAs.get(terminalId)
    // A remount may find an in-memory wait whose saved copy predates
    // this runtime. Even if reading or rewriting storage fails, remember
    // which key must be removed before the first write.
    if (previous === undefined) persistedAs.set(terminalId, key)
    if (savePoolWait(ls, entry, Date.now(), previous)) persistedAs.set(terminalId, key)
  }

  const persist = (terminalId: string, r: PoolRotation): void => {
    const leaf = findPane(terminalId)
    const sessionId = r.sessionId
    if (!ls || sessionId === undefined || r.resumeAt === undefined || !matchesWait(leaf, r)) return
    const now = Date.now()
    const handoffDir = usableHandoff(r)
    save(terminalId, {
      sessionId,
      workspaceId: leaf.workspaceId,
      paneOwner: leaf.paneOwner,
      spawnId: r.spawnId ?? priorSpawn.get(terminalId),
      poolId: r.poolId,
      fromAccount: r.fromAccount,
      fromIdentity: r.fromIdentity,
      resumeAt: r.resumeAt,
      waitingSince: r.waitingSince ?? now,
      hardLimit: r.trigger === 'hard-limit',
      continuedAt: r.continued ? r.continuedAt ?? r.waitingSince ?? r.phaseAt : undefined,
      mode: r.waitMode ?? 'resume',
      paused: r.paused,
      cycleKey: r.cycleKey,
      noticeAt: r.noticeAt,
      ...(handoffDir !== undefined ? { handoffDir } : {}),
      ...(r.handoffs !== undefined ? { handoffs: r.handoffs } : {})
    })
  }

  const unpersist = (terminalId: string): boolean => {
    const key = persistedAs.get(terminalId)
    if (ls && key !== undefined && !deletePoolWait(ls, key, Date.now())) return false
    persistedAs.delete(terminalId)
    return true
  }

  const onEnter = (terminalId: string): void => {
    const r = store.getState().get(terminalId)
    if (r === undefined) return
    const now = Date.now()
    const pool = useAccountPoolStore.getState().pools.find((p) => p.id === r.poolId)
    const patch: Partial<PoolRotation> = {}
    const leaf = findPane(terminalId)
    const identity = memberIdentity(r.fromAccount)
    if (!r.fromIdentity && identity) patch.fromIdentity = identity
    if (!r.sessionId) patch.sessionId = leaf?.sessionId ?? leaf?.resumeSessionId
    if (!r.spawnId && !adoptedAt.has(terminalId)) patch.spawnId = getTerminalSpawnId(terminalId)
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
    if (!quiet.has(terminalId)) notify(terminalId, { kind: 'exhausted', resumeAt: known && next.waitMode !== 'notify' ? next.resumeAt : undefined })
  }

  const onLeave = (terminalId: string): void => {
    unpersist(terminalId)
    adoptedAt.delete(terminalId)
    priorSpawn.delete(terminalId)
    const delivery = deliveries.get(terminalId)
    deliveries.delete(terminalId)
    delivery?.cancel()
  }

  /** A paused rotation, scheduled native retry or new block before paste
   *  leaves the wait intact. Once the first write starts, never re-arm it. */
  const deferDelivery = (terminalId: string, delivery: Delivery): void => {
    if (delivery.started || deliveries.get(terminalId) !== delivery) return
    deliveries.delete(terminalId)
    delivery.cancel()
    const r = store.getState().get(terminalId)
    if (!disposed && r?.phase === 'waiting-reset') persist(terminalId, r)
  }

  const suppress = (terminalId: string, r: PoolRotation, until: number): void => {
    const now = Date.now()
    store.getState().reset(terminalId)
    store.getState().patch(terminalId, { suppressedFor: r.fromAccount, suppressedUntil: until })
    const leaf = findPane(terminalId)
    if (!ls || !r.sessionId || until <= now || !matchesWait(leaf, r)) return
    save(terminalId, {
      sessionId: r.sessionId, poolId: r.poolId, fromAccount: r.fromAccount,
      workspaceId: leaf.workspaceId, paneOwner: leaf.paneOwner, fromIdentity: r.fromIdentity,
      resumeAt: until, waitingSince: now, mode: 'notify', hardLimit: false,
      suppressed: true, cycleKey: r.cycleKey, paused: r.paused
    })
  }

  const finishResume = (terminalId: string, e: RotationEvent, alert = true): void => {
    deliveries.delete(terminalId)
    const r = store.getState().get(terminalId)
    if (!r || r.phase !== 'waiting-reset') return
    if (e.kind === 'available') suppress(terminalId, r, suppressionEnd(r, r.fromAccount, Date.now()))
    else store.getState().reset(terminalId)
    notify(terminalId, e, alert)
  }

  const handleDue = async (terminalId: string): Promise<void> => {
    inFlight.add(terminalId)
    try {
      const first = store.getState().get(terminalId)
      if (first === undefined || first.paused || !poolInventoryReady()) return
      const identity = first.fromIdentity ?? memberIdentity(first.fromAccount)
      // Login state is read on demand; a stale `expired` would hide a member.
      await useAccountPoolStore.getState().refreshPoolStatuses(first.poolId, true)
      const r = store.getState().get(terminalId)
      const now = Date.now()
      if (disposed || r !== first || r.phase !== 'waiting-reset' || !isDue(r, now) || !poolInventoryReady()) return
      const pool = poolById(r.poolId)
      const leaf = findPane(terminalId)
      if (!pool || !pool.members.includes(r.fromAccount) || !matchesWait(leaf, r)) {
        // The pool was deleted or the pane left it: nothing to wait for.
        store.getState().reset(terminalId)
        return
      }
      const spawnId = r.spawnId ?? getTerminalSpawnId(terminalId)
      if (!livePoolProcess(leaf, spawnId)) return
      const refreshed = memberIdentity(r.fromAccount)
      if (identity && !refreshed) return
      if (identity && identity !== refreshed) {
        finishResume(terminalId, { kind: 'resume-failed', error: 'the login changed' })
        return
      }
      const notifyOnly = r.waitMode === 'notify' || pool.whenExhausted === 'notify'
      const decision = decideOnDue({
        pool,
        current: accountOf(leaf, r),
        lookup: currentMemberLookup(pool),
        now,
        rotation: r,
        // A self-started turn consumes only a continue prompt. Notify-only
        // still needs its availability alert and suppression for this cycle.
        workingSince: notifyOnly ? undefined : lastWorkAt.get(terminalId),
        continued: !notifyOnly && r.continued,
        waitingSince: r.waitingSince ?? r.phaseAt
      })
      if (decision.kind === 'reschedule') {
        store.getState().patch(terminalId, { resumeAt: decision.resumeAt, fromIdentity: refreshed })
        return
      }
      if (decision.kind === 'skip-working') {
        // It continued on its own (autoContinueAtUsageLimit or the user):
        // record it, but nothing to chime about.
        finishResume(terminalId, { kind: 'resumed' }, false)
        return
      }
      if (notifyOnly) {
        finishResume(terminalId, { kind: 'available' })
        return
      }
      if (nativeRetry(terminalId)) return
      if (decision.kind === 'switch') {
        store.getState().setPhase(terminalId, 'waiting-idle', { target: decision.target, spawnId, fromIdentity: refreshed })
        return
      }
      const valid = (): boolean => {
        const cur = store.getState().get(terminalId)
        const pane = findPane(terminalId)
        const latest = poolById(r.poolId)
        return !disposed && cur === r && matchesWait(pane, r) && livePoolProcess(pane, spawnId) && !nativeRetry(terminalId) &&
          !!latest && latest.whenExhausted !== 'notify' && canContinue(r.poolId, r.fromAccount, refreshed ?? identity) &&
          (lastWorkAt.get(terminalId) ?? 0) <= (r.waitingSince ?? r.phaseAt)
      }
      const prompt = await verifiedContinuePrompt(r, 'reset')
      if (!valid()) return
      if (prompt === undefined) {
        finishResume(terminalId, { kind: 'resumed' }, false)
        return
      }
      const delivery: Delivery = { cancel: () => {}, valid, started: false }
      const active = (): boolean => deliveries.get(terminalId) === delivery && !disposed
      deliveries.set(terminalId, delivery)
      delivery.cancel = deliverHandoffBrief(terminalId, getTerminalGeneration(terminalId), prompt, {
        held: () => {},
        delivered: () => { if (active()) finishResume(terminalId, { kind: 'resumed' }) },
        pasted: (reason) => {
          if (active()) finishResume(terminalId, { kind: 'resume-failed', error: `the prompt is in the input box, Enter was withheld: ${reason}` })
        },
        failed: (error) => {
          if (!active()) return
          if (!delivery.started && !valid()) deferDelivery(terminalId, delivery)
          else finishResume(terminalId, { kind: 'resume-failed', error })
        }
      }, undefined, {
        pool: true,
        valid: () => active() && valid(),
        beforeWrite: () => {
          if (!active() || delivery.started || !valid()) return false
          if (!unpersist(terminalId)) {
            deferDelivery(terminalId, delivery)
            return false
          }
          delivery.started = true
          return true
        }
      })
    } catch {
      // A transient read failure must never be treated as a free account.
      // The next wake retries the original wait.
    } finally {
      inFlight.delete(terminalId)
    }
  }

  const adoptPass = (): void => {
    if (pending.size === 0) return
    const now = Date.now()
    const plan = adoptWaits([...pending.values()], allLeaves(), now, startedAt)
    for (const key of plan.drop) {
      pending.delete(key)
      if (ls) deletePoolWait(ls, key, now)
    }
    for (const { terminalId, entry } of plan.adopt) {
      const key = poolWaitKey(entry)
      pending.delete(key)
      const s = store.getState()
      const r = s.ensure(terminalId, entry.poolId, entry.fromAccount, now)
      if (r.phase === 'waiting-reset') {
        if (r.sessionId === entry.sessionId && r.fromAccount === entry.fromAccount) {
          persistedAs.set(terminalId, key)
          persist(terminalId, r)
        }
        continue
      }
      if (r.phase !== 'idle') {
        // The pane is already in another cycle: the stored wait is stale.
        if (ls) deletePoolWait(ls, key, now)
        continue
      }
      // The first save replaces an unambiguous legacy record atomically.
      persistedAs.set(terminalId, key)
      if (entry.suppressed) {
        const leaf = findPane(terminalId)
        if (leaf) save(terminalId, { ...entry, workspaceId: leaf.workspaceId, paneOwner: leaf.paneOwner })
        s.patch(terminalId, { suppressedFor: entry.fromAccount, suppressedUntil: entry.resumeAt,
          lastRotationCycle: entry.cycleKey, paused: entry.paused === true, sessionId: entry.sessionId })
        continue
      }
      quiet.add(terminalId)
      adoptedAt.set(terminalId, now)
      if (entry.spawnId) priorSpawn.set(terminalId, entry.spawnId)
      s.setPhase(terminalId, 'waiting-reset', {
        sessionId: entry.sessionId,
        spawnId: undefined,
        paused: entry.paused === true,
        cycleKey: entry.cycleKey,
        lastRotationCycle: entry.cycleKey,
        fromAccount: entry.fromAccount,
        fromIdentity: entry.fromIdentity,
        trigger: entry.hardLimit ? ('hard-limit' as const) : ('blocked' as const),
        resumeAt: entry.resumeAt,
        waitingSince: entry.waitingSince,
        continued: entry.continuedAt !== undefined,
        continuedAt: entry.continuedAt,
        noticeAt: entry.noticeAt,
        waitMode: entry.mode,
        ...(entry.handoffDir !== undefined ? { handoffDir: entry.handoffDir } : {}),
        // An entry from before `handoffs` was stored: a dir means written.
        handoffs: entry.handoffs ?? (entry.handoffDir !== undefined ? ('written' as const) : undefined)
      }, now)
      quiet.delete(terminalId)
    }
  }

  const tick = (): void => {
    if (disposed) return
    adoptPass()
    if (!poolInventoryReady()) return
    const now = Date.now()
    for (const [terminalId, r] of Object.entries(store.getState().byId)) {
      if (r.phase !== 'waiting-reset') continue
      const leaf = findPane(terminalId)
      const pool = poolById(r.poolId)
      if (!matchesWait(leaf, r) || !pool?.members.includes(r.fromAccount) ||
          (r.spawnId && getTerminalSpawnId(terminalId) && getTerminalSpawnId(terminalId) !== r.spawnId)) {
        store.getState().reset(terminalId)
        continue
      }
      const delivery = deliveries.get(terminalId)
      if (delivery && !delivery.started && !delivery.valid()) deferDelivery(terminalId, delivery)
      if (r.paused || inFlight.has(terminalId) || deliveries.has(terminalId)) continue
      // Login metadata can arrive after the initial inventory or a legacy
      // wait. Pin the first known value without rebinding a saved login.
      const identity = memberIdentity(r.fromAccount)
      if (!r.fromIdentity && identity) store.getState().patch(terminalId, { fromIdentity: identity })
      if (r.waitMode !== 'notify' && pool.whenExhausted === 'notify') {
        store.getState().patch(terminalId, { waitMode: 'notify' })
        continue
      }
      if (!isDue(r, now)) {
        // A newly reported earlier reset, cleared block or new member can
        // shorten a weekly wait. Preserve the grace period on first use.
        if (r.resumeAt !== undefined && r.resumeAt > now + RESET_GRACE_MS) {
          const due = decideOnDue({ pool, current: r.fromAccount, lookup: currentMemberLookup(pool),
            now, rotation: r, waitingSince: r.waitingSince ?? r.phaseAt })
          const earlier = due.kind === 'reschedule' ? due.resumeAt : now + RESET_GRACE_MS
          if (earlier < r.resumeAt) store.getState().patch(terminalId, { resumeAt: earlier })
        }
        continue
      }
      const at = adoptedAt.get(terminalId)
      const gate = dueGate({
        adopted: at !== undefined,
        sameProcess: priorSpawn.has(terminalId) && priorSpawn.get(terminalId) === getTerminalSpawnId(terminalId),
        sessionSeen: sessionSeen.get(terminalId)?.sessionId === r.sessionId &&
          sessionSeen.get(terminalId)?.spawnId === getTerminalSpawnId(terminalId),
        agentState: useAgentStateStore.getState().byId[terminalId]?.state,
        adoptedForMs: at === undefined ? undefined : now - at
      })
      if (gate && livePoolProcess(leaf, r.spawnId ?? getTerminalSpawnId(terminalId))) void handleDue(terminalId)
    }
  }

  const unsubRotation = store.subscribe((cur, prev) => {
    if (cur.byId === prev.byId) return
    for (const [id, r] of Object.entries(cur.byId)) {
      if (r.phase === 'waiting-reset' && prev.byId[id]?.phase !== 'waiting-reset') onEnter(id)
      else if (r.phase === 'waiting-reset' && prev.byId[id] !== r) {
        const delivery = deliveries.get(id)
        if (delivery) deferDelivery(id, delivery)
        else persist(id, r)
      }
    }
    for (const [id, r] of Object.entries(prev.byId)) {
      if (r.phase === 'waiting-reset' && cur.byId[id]?.phase !== 'waiting-reset') onLeave(id)
      if (r.suppressedFor !== undefined && cur.byId[id]?.suppressedFor === undefined && cur.byId[id]?.phase !== 'waiting-reset') unpersist(id)
    }
  })

  const unsubAgent = useAgentStateStore.subscribe((cur, prev) => {
    if (cur.byId === prev.byId) return
    let adoptedSettled = false
    for (const [id, a] of Object.entries(cur.byId)) {
      const was = prev.byId[id]?.state
      if (was === a.state) continue
      // Blocked counts too: a permission prompt means the agent took up work.
      if ((a.state === 'working' || a.state === 'blocked') && was !== 'working' && was !== 'blocked') {
        lastWorkAt.set(id, a.sinceMs)
        const r = store.getState().get(id)
        // A notify-only wait has no continuation to consume. Keep its
        // pending availability check alive through an intervening turn.
        if (r?.phase === 'waiting-reset' && r.waitMode !== 'notify' && a.sinceMs >= (r.waitingSince ?? r.phaseAt)) {
          // Persist immediately. Restarting before the due tick must not
          // turn completed work into a second automatic prompt.
          store.getState().patch(id, { continued: true, continuedAt: Math.max(r.continuedAt ?? 0, a.sinceMs) })
        }
      }
      if (a.state === 'idle' && adoptedAt.has(id)) adoptedSettled = true
    }
    // A missed reset waits for the adopted pane to settle idle; check at once.
    if (adoptedSettled) tick()
  })

  const unsubApp = useAppStore.subscribe((cur, prev) => {
    if (cur.workspaces === prev.workspaces) return
    for (const [id, r] of Object.entries(store.getState().byId)) {
      if (r.phase === 'waiting-reset' && !matchesWait(findPane(id), r)) store.getState().reset(id)
    }
    if (pending.size > 0) adoptPass()
  })
  const unsubPools = useAccountPoolStore.subscribe((cur, prev) => {
    if (cur.loaded && (!prev.loaded || cur.pools !== prev.pools || (deliveries.size && cur.blocks !== prev.blocks))) tick()
  })

  let unlistenSession: (() => void) | undefined
  let disposed = false
  void onAgentSession((e) => {
    const leaf = findPane(e.terminalId)
    if (disposed || e.agentId !== 'claude-code' || !leaf || !livePoolProcess(leaf, e.spawnId) ||
        e.sessionId !== (leaf.sessionId ?? leaf.resumeSessionId)) return
    sessionSeen.set(e.terminalId, { sessionId: e.sessionId, spawnId: e.spawnId })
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
      // The block or full window that started the wait is still there: without
      // this the next tick would start the same wait again (and say "used up"
      // twice). SWA-114's upkeep lifts it once the account is free again, the
      // pane runs elsewhere, or this wait's reset time passed with no live
      // block (an account without usage samples never reads free).
      suppress(terminalId, r, suppressionEnd(r, r.fromAccount, Date.now()))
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
    unsubPools()
    unlistenSession?.()
    for (const [id, delivery] of deliveries) {
      delivery.cancel()
      // An in-memory remount must not schedule an ambiguous write again.
      if (delivery.started && store.getState().get(id)?.phase === 'waiting-reset') store.getState().reset(id)
    }
    deliveries.clear()
    store.getState().setHandlers({ cancelWait: undefined })
  }
}

/** Mounted once in App.tsx. */
export function usePoolWaitRuntime(): void {
  useEffect(() => startPoolWaitRuntime(), [])
}
