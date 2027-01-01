import { useEffect } from 'react'
import { devLog } from '@/lib/dev-log'
import { deliverHandoffBrief } from '@/lib/handoff-delivery'
import { collectLeaves, type LeafNode } from '@/lib/layout-tree'
import { noteOwnDraft } from '@/lib/own-draft'
import { rotationLog } from '@/lib/pool-log'
import { armVerdict, type ArmVerdict } from '@/lib/pool-wrapup'
import { DEFAULT_TEMPLATE_ID } from '@/lib/templates'
import { getKeyEventCount, getTerminalGeneration, getTerminalSpawnId } from '@/lib/terminal-registry'
import { HOLD_RECHECK_MS } from '@/lib/war-room-delivery'
import { poolLog } from '@/tauri/diagnostics'
import { onPoolWrapup, poolWrapupArm, poolWrapupClaim, poolWrapupDisarm, type PoolWrapupEvent } from '@/tauri/pool'
import { currentMemberLookup, useAccountPoolStore } from '@/store/account-pool-store'
import { useAccountUsageStore } from '@/store/account-usage-store'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useAppStore } from '@/store/app-store'
import { usePendingSwitchStore } from '@/store/pending-switch-store'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import type { PoolRotation } from '@/lib/pool-rotation'
import { usePoolRotationStore } from '@/store/pool-rotation-store'
import { automationInputRevision } from '@/store/terminal-typing-store'
import { dropPoolPending, notifyPool } from './pool-rotation-runtime'
import { livePoolProcess, poolById, poolInventoryReady } from './pool-runtime-binding'

/**
 * SWA-113: the wrap-up notice of the account pool. Owns the rotation
 * entries of pooled Claude panes (`ensure`/`drop`) and the move
 * `idle -> preparing`; SWA-114 takes it from there once the notice was
 * delivered and the following turn ended.
 *
 * Two delivery paths, one notice: Rust hands it to the agent on its next
 * main-session tool call (`pool:wrapup` event, via 'hook'), or — if the
 * agent is idle first — this runtime pastes it as a prompt, claiming it
 * from Rust right before the paste (`beforePaste`). Whoever comes first
 * takes the slot; the other finds nothing.
 */

interface PooledPane {
  leaf: LeafNode
  terminalId: string
  poolId: string
  account: string | null
  agentId: string
  sessionId?: string
}

function pooledPanes(): Map<string, PooledPane> {
  const out = new Map<string, PooledPane>()
  for (const w of useAppStore.getState().workspaces) {
    for (const leaf of collectLeaves(w.layout)) {
      const agentId = leaf.agentId ?? DEFAULT_TEMPLATE_ID
      if (!leaf.terminalId || !leaf.poolId || agentId !== 'claude-code') continue
      out.set(leaf.terminalId, {
        leaf,
        terminalId: leaf.terminalId,
        poolId: leaf.poolId,
        account: leaf.accountId ?? null,
        agentId,
        sessionId: leaf.sessionId ?? leaf.resumeSessionId
      })
    }
  }
  return out
}

/** Arms in flight (one per pane) and prompt deliveries with their cancel. */
interface Arm {
  terminalId: string
  spawnId: string
  sessionId: string
  cycleKey: string
  poolId: string
  account: string | null
  cancelled?: boolean
}
const arming = new Map<string, Arm>()
/** Panes with a slot this runtime armed and has not seen delivered. A phase
 *  that leaves `preparing` some other way (cancel, pause, SWA-114 fallback)
 *  must not leave the slot for a later tool call to pick up. */
const armed = new Set<string>()
/** A hook delivery that arrived before `arm()` moved the phase to
 *  `preparing` (the agent's next tool call can beat the IPC answer). */
const early = new Map<string, PoolWrapupEvent>()

function verdictFor(pane: PooledPane, rotation: PoolRotation, nowMs: number): ArmVerdict | null {
  const pool = poolById(pane.poolId)
  const spawnId = getTerminalSpawnId(pane.terminalId)
  if (!pool || pool.provider !== pane.agentId || !pool.members.includes(pane.account) ||
      rotation.poolId !== pane.poolId || usePendingSwitchStore.getState().byId[pane.terminalId] ||
      !livePoolProcess(pane.leaf, spawnId)) return null
  const lookup = currentMemberLookup(pool)
  return armVerdict({
    pool, account: pane.account, agentId: pane.agentId, sessionId: pane.sessionId, spawnId, rotation,
    usage: lookup(pane.account)?.usage, lookup, nowMs
  })
}

/** Re-read both the source sample and available destinations. A corrected
 * sample, a reset or a different conversation can invalidate a pending slot. */
function validArm(a: Arm, phase: 'idle' | 'preparing', now = Date.now()): boolean {
  if (a.cancelled) return false
  const pane = pooledPanes().get(a.terminalId)
  const r = usePoolRotationStore.getState().get(a.terminalId)
  if (!pane || !r || r.phase !== phase || pane.poolId !== a.poolId || pane.account !== a.account ||
      pane.sessionId !== a.sessionId || getTerminalSpawnId(a.terminalId) !== a.spawnId) return false
  if (phase === 'preparing' && (r.trigger !== 'threshold' || r.noticeAt !== undefined || r.cycleKey !== a.cycleKey ||
      r.sessionId !== a.sessionId || r.spawnId !== a.spawnId || r.fromAccount !== a.account)) return false
  const v = verdictFor(pane, phase === 'idle' ? r : { ...r, phase: 'idle', lastNoticeCycle: undefined }, now)
  return v?.kind === 'arm' && v.cycleKey === a.cycleKey
}

function prepared(terminalId: string, r: PoolRotation): Arm | undefined {
  if (!r.spawnId || !r.sessionId || !r.cycleKey) return
  return { terminalId, spawnId: r.spawnId, sessionId: r.sessionId, cycleKey: r.cycleKey, poolId: r.poolId, account: r.fromAccount }
}

function noteHookDelivery({ terminalId, cycleKey, atMs, sessionId, spawnId }: PoolWrapupEvent): boolean {
  const store = usePoolRotationStore.getState()
  const r = store.get(terminalId)
  if (!r || !validArm({ terminalId, cycleKey, sessionId, spawnId, poolId: r.poolId, account: r.fromAccount }, 'preparing')) return false
  stopDelivery(terminalId)
  store.patch(terminalId, { noticeAt: atMs, noticeVia: 'hook', handoffs: 'written' })
  poolLog(terminalId, 'notice-sent', { via: 'hook' })
  return true
}
const delivering = new Map<string, () => void>()

function stopDelivery(terminalId: string): void {
  delivering.get(terminalId)?.()
  delivering.delete(terminalId)
}

function dropPane(terminalId: string): void {
  const store = usePoolRotationStore.getState()
  const r = store.get(terminalId)
  stopDelivery(terminalId)
  early.delete(terminalId)
  // A pool move queued for it goes too (never a user's pick): the pane is
  // no longer the pool's to move.
  dropPoolPending(terminalId, 'left-pool')
  store.drop(terminalId)
  // An armed notice must not reach a pane that left its pool.
  if (armed.has(terminalId) || arming.has(terminalId) || (r?.phase === 'preparing' && r.noticeAt === undefined)) onPaused(terminalId)
}

/**
 * SWA-119: threshold crossed, nobody to move to. Keeps the header's
 * `stuck` current and notifies once per cycle (`lastStuckCycle` outlives
 * `reset`), so a full pool is visible without nagging on every tick.
 */
function noteStuck(terminalId: string, r: PoolRotation, v: Extract<ArmVerdict, { kind: 'stuck' }>): void {
  const store = usePoolRotationStore.getState()
  const patch: Partial<PoolRotation> = {}
  if (r.stuck?.cycleKey !== v.cycleKey || r.stuck.earliestFree !== v.earliestFree) {
    patch.stuck = v.earliestFree === undefined ? { cycleKey: v.cycleKey } : { cycleKey: v.cycleKey, earliestFree: v.earliestFree }
  }
  const announce = r.lastStuckCycle !== v.cycleKey
  if (announce) patch.lastStuckCycle = v.cycleKey
  if (Object.keys(patch).length > 0) store.patch(terminalId, patch)
  if (announce) notifyPool(terminalId, { kind: 'no-target', earliestFree: v.earliestFree })
}

/** SWA-119: pause ended a `preparing` cycle. Stop a waiting prompt delivery
 *  and disarm the slot now, so no tool call takes the notice meanwhile. */
function onPaused(terminalId: string): void {
  const pending = arming.get(terminalId)
  if (pending) pending.cancelled = true
  stopDelivery(terminalId)
  early.delete(terminalId)
  armed.delete(terminalId)
  void poolWrapupDisarm(terminalId).catch(() => {})
}

async function arm(pane: PooledPane, { cycleKey, reason }: Extract<ArmVerdict, { kind: 'arm' }>, spawnId: string, sessionId: string): Promise<void> {
  const store = usePoolRotationStore.getState()
  const attempt: Arm = { terminalId: pane.terminalId, poolId: pane.poolId, account: pane.account, cycleKey, spawnId, sessionId }
  arming.set(pane.terminalId, attempt)
  try {
    let handoffDir: string | undefined
    let error: string | undefined
    try {
      const pool = poolById(pane.poolId)
      if (!pool) return
      handoffDir = (await poolWrapupArm({
        terminalId: pane.terminalId, spawnId, sessionId, cycleKey, pool, source: pane.account
      })).handoffDir
    } catch (e) {
      error = String(e)
    }
    // The pane respawned, left the pool, was paused or started a cycle meanwhile.
    if (!validArm(attempt, 'idle')) {
      early.delete(pane.terminalId)
      await poolWrapupDisarm(pane.terminalId).catch(() => {})
      return
    }
    // No folder (refused root, disk error): no notice, but the rotation still
    // goes ahead without handoffs — SWA-114's undelivered-notice fallback.
    if (error !== undefined) devLog('pool-wrapup.arm-failed', { terminalId: pane.terminalId, error }, 'warn')
    if (handoffDir !== undefined) armed.add(pane.terminalId)
    const moved = store.setPhase(pane.terminalId, 'preparing', {
      trigger: 'threshold',
      reason,
      cycleKey,
      lastNoticeCycle: cycleKey,
      sessionId,
      spawnId,
      fromAccount: pane.account,
      handoffDir,
      handoffs: handoffDir === undefined ? 'none' : undefined,
      stuck: undefined
    })
    if (moved) poolLog(pane.terminalId, 'notice-armed', { folder: handoffDir !== undefined, ...rotationLog({ trigger: 'threshold', reason }) })
    const hit = early.get(pane.terminalId)
    early.delete(pane.terminalId)
    if (moved && hit !== undefined) noteHookDelivery(hit)
    if (!moved) onPaused(pane.terminalId)
  } finally {
    arming.delete(pane.terminalId)
  }
}

function deliverByPrompt(arm: Arm): void {
  const { terminalId, cycleKey, spawnId, sessionId } = arm
  const valid = (): boolean => validArm(arm, 'preparing')
  const settle = (): void => {
    delivering.delete(terminalId)
    // The slot has either been taken or abandoned. No retry on this cycle.
    if (armed.delete(terminalId)) void poolWrapupDisarm(terminalId).catch(() => {})
  }
  let notice: { body: string; revision: number } | undefined
  const cancel = deliverHandoffBrief(
    terminalId,
    getTerminalGeneration(terminalId),
    '',
    {
      held: () => {},
      delivered: (at) => {
        settle()
        if (valid()) {
          // Files are verified separately before directing the agent to them.
          usePoolRotationStore.getState().patch(terminalId, { noticeAt: at, noticeVia: 'prompt', handoffs: 'written' })
          poolLog(terminalId, 'notice-sent', { via: 'prompt' })
        }
      },
      // Enter withheld (user typed, prompt appeared): the notice sits in the
      // box unsent; SWA-114 proceeds via its undelivered fallback, which must
      // not wait for our own text as if it were the user's draft.
      pasted: (reason) => {
        settle()
        if (notice) noteOwnDraft(terminalId, { spawnId, body: notice.body, revision: notice.revision })
        devLog('pool-wrapup.pasted', { terminalId, reason })
      },
      failed: (error) => {
        settle()
        devLog('pool-wrapup.failed', { terminalId, error })
      },
      // The hook path won: its `pool:wrapup` event sets the notice fields.
      skipped: settle
    },
    undefined,
    {
      pool: true,
      valid,
      // Checked right before the paste: the user may have paused (or the
      // cycle ended) while the delivery waited for the box. `null` = write
      // nothing; the tick disarms the slot once the phase left `preparing`.
      beforePaste: () => {
        if (!valid()) return Promise.resolve(null)
        return poolWrapupClaim(terminalId, spawnId, sessionId, cycleKey).then(body => {
          if (body !== null) notice = { body, revision: automationInputRevision(terminalId, getKeyEventCount(terminalId)) }
          return body
        })
      }
    }
  )
  delivering.set(terminalId, cancel)
}

export function tickPoolWrapup(now = Date.now()): void {
  const panes = pooledPanes()
  const store = usePoolRotationStore.getState()
  for (const terminalId of Object.keys(store.byId)) {
    const pane = panes.get(terminalId)
    if (pane === undefined || pane.poolId !== store.byId[terminalId].poolId) dropPane(terminalId)
  }
  for (const [id, attempt] of arming) {
    if (!attempt.cancelled && !validArm(attempt, 'idle', now)) onPaused(id)
  }
  for (const pane of panes.values()) {
    if (!poolInventoryReady()) {
      // Initial loading and read failures cannot prove deletion. Retain
      // persisted waits, but never send a pending notice on stale state.
      if (store.get(pane.terminalId)?.phase === 'preparing') {
        onPaused(pane.terminalId)
        store.reset(pane.terminalId)
        store.patch(pane.terminalId, { lastNoticeCycle: undefined })
      }
      continue
    }
    const pool = poolById(pane.poolId)
    const pending = usePendingSwitchStore.getState().byId[pane.terminalId]
    if (!pool || pool.provider !== pane.agentId || !pool.members.includes(pane.account)) {
      // Joining can temporarily leave a pane on a non-member account.
      // Never arm it or restore a provisional join after a crash.
      if (store.get(pane.terminalId)) dropPane(pane.terminalId)
      if (!pool || pending?.joinPoolId !== pane.poolId || !pool.members.includes(pending.to ?? null)) {
        useAppStore.getState().setPanePool(pane.leaf.id, undefined)
      }
      continue
    }
    const r = store.ensure(pane.terminalId, pane.poolId, pane.account, now)
    const attempt = prepared(pane.terminalId, r)
    if (r.phase === 'preparing' && r.trigger === 'threshold' && r.noticeAt === undefined &&
        (!attempt || !validArm(attempt, 'preparing', now))) {
      onPaused(pane.terminalId)
      store.reset(pane.terminalId, pane.account, now)
      store.patch(pane.terminalId, { lastNoticeCycle: undefined })
      continue
    }
    // A prompt delivery for a cycle that ended (pause, cancel) stops here.
    if (delivering.has(pane.terminalId) && (r.phase !== 'preparing' || r.paused)) stopDelivery(pane.terminalId)
    // Delivered (either path took the slot) or given up: release it once.
    if (armed.has(pane.terminalId) && (r.phase !== 'preparing' || r.noticeAt !== undefined)) {
      armed.delete(pane.terminalId)
      if (r.noticeAt === undefined) void poolWrapupDisarm(pane.terminalId).catch(() => {})
    }
    // Reattached after an app restart: it stays in its pool, but nothing
    // moves before the conversation is known again (session-proof).
    if (pane.leaf.unverifiedSession) continue
    if (r.phase === 'idle') {
      if (arming.has(pane.terminalId)) continue
      const spawnId = getTerminalSpawnId(pane.terminalId)
      const verdict = verdictFor(pane, r, now)
      if (r.stuck !== undefined && r.stuck.cycleKey !== verdict?.cycleKey && r.skipped.length) {
        store.patch(pane.terminalId, { skipped: [], stuck: undefined })
        continue
      }
      if (verdict?.kind === 'stuck') {
        noteStuck(pane.terminalId, r, verdict)
        continue
      }
      // Below the threshold again, a member freed up, paused: no chip.
      if (r.stuck !== undefined) store.patch(pane.terminalId, { stuck: undefined })
      if (verdict?.kind === 'arm' && spawnId !== undefined && pane.sessionId !== undefined) {
        void arm(pane, verdict, spawnId, pane.sessionId)
      }
      continue
    }
    if (
      r.phase === 'preparing' &&
      r.trigger === 'threshold' &&
      r.handoffDir !== undefined &&
      r.noticeAt === undefined &&
      attempt !== undefined &&
      armed.has(pane.terminalId) &&
      !r.paused &&
      !delivering.has(pane.terminalId) &&
      useAgentStateStore.getState().byId[pane.terminalId]?.state === 'idle'
    ) {
      deliverByPrompt(attempt)
    }
  }
}

/** Mount once in App: a tick every `HOLD_RECHECK_MS` and on agent-state
 *  changes, plus the hook path's delivery event. */
export function usePoolWrapupScheduler(): void {
  useEffect(() => {
    const unlisten = onPoolWrapup((e) => {
      const pending = arming.get(e.terminalId)
      if (!noteHookDelivery(e) && pending && !pending.cancelled && pending.cycleKey === e.cycleKey &&
          pending.sessionId === e.sessionId && pending.spawnId === e.spawnId) {
        early.set(e.terminalId, e)
      }
    })
    usePoolRotationStore.getState().setHandlers({ paused: onPaused })
    const timer = window.setInterval(() => tickPoolWrapup(), HOLD_RECHECK_MS)
    // Let synchronous join + queue finish before pruning a non-member. Do
    // not wait for a timer to cancel a notice on corrected usage or leave.
    let active = true
    let scheduled = false
    const schedule = () => {
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        if (active) tickPoolWrapup()
      })
    }
    const listeners = [
      useAccountUsageStore.subscribe(schedule), useAccountPoolStore.subscribe(schedule),
      useAgentAccountsStore.subscribe(schedule),
      useAppStore.subscribe((cur, prev) => { if (cur.workspaces !== prev.workspaces) schedule() }),
      usePendingSwitchStore.subscribe((cur, prev) => { if (cur.byId !== prev.byId) schedule() })
    ]
    const unsubscribe = useAgentStateStore.subscribe((cur, prev) => {
      for (const id of Object.keys(usePoolRotationStore.getState().byId)) {
        if (cur.byId[id] !== prev.byId[id]) {
          tickPoolWrapup()
          return
        }
      }
    })
    return () => {
      active = false
      for (const unsub of listeners) unsub()
      for (const id of new Set([...arming.keys(), ...armed, ...delivering.keys()])) onPaused(id)
      window.clearInterval(timer)
      unsubscribe()
      usePoolRotationStore.getState().setHandlers({ paused: undefined })
      void unlisten.then((fn) => fn())
    }
  }, [])
}
