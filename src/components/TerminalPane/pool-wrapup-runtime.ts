import { useEffect } from 'react'
import { accountUsageKey } from '@/lib/account-usage'
import { devLog } from '@/lib/dev-log'
import { deliverHandoffBrief } from '@/lib/handoff-delivery'
import { collectLeaves } from '@/lib/layout-tree'
import { armVerdict, type ArmVerdict } from '@/lib/pool-wrapup'
import { DEFAULT_TEMPLATE_ID } from '@/lib/templates'
import { getTerminalGeneration, getTerminalSpawnId } from '@/lib/terminal-registry'
import { HOLD_RECHECK_MS } from '@/lib/war-room-delivery'
import { onPoolWrapup, poolWrapupArm, poolWrapupClaim, poolWrapupDisarm } from '@/tauri/pool'
import { currentMemberLookup, useAccountPoolStore } from '@/store/account-pool-store'
import { useAccountUsageStore } from '@/store/account-usage-store'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useAppStore } from '@/store/app-store'
import type { PoolRotation } from '@/lib/pool-rotation'
import { usePoolRotationStore } from '@/store/pool-rotation-store'
import { dropPoolPending, notifyPool } from './pool-rotation-runtime'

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
const arming = new Set<string>()
/** Panes with a slot this runtime armed and has not seen delivered. A phase
 *  that leaves `preparing` some other way (cancel, pause, SWA-114 fallback)
 *  must not leave the slot for a later tool call to pick up. */
const armed = new Set<string>()
/** A hook delivery that arrived before `arm()` moved the phase to
 *  `preparing` (the agent's next tool call can beat the IPC answer). */
const early = new Map<string, { cycleKey: string; atMs: number }>()

function noteHookDelivery(terminalId: string, cycleKey: string, atMs: number): boolean {
  const store = usePoolRotationStore.getState()
  const r = store.get(terminalId)
  if (r?.phase !== 'preparing' || r.cycleKey !== cycleKey || r.noticeAt !== undefined) return false
  store.patch(terminalId, { noticeAt: atMs, noticeVia: 'hook', handoffs: 'written' })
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
  store.drop(terminalId)
  // A pool move queued for it goes too (never a user's pick): the pane is
  // no longer the pool's to move.
  dropPoolPending(terminalId)
  // An armed notice must not reach a pane that left its pool.
  if (armed.delete(terminalId) || (r?.phase === 'preparing' && r.noticeAt === undefined)) void poolWrapupDisarm(terminalId).catch(() => {})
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
  stopDelivery(terminalId)
  early.delete(terminalId)
  armed.delete(terminalId)
  void poolWrapupDisarm(terminalId).catch(() => {})
}

async function arm(pane: PooledPane, cycleKey: string, spawnId: string, sessionId: string): Promise<void> {
  const store = usePoolRotationStore.getState()
  arming.add(pane.terminalId)
  try {
    let handoffDir: string | undefined
    let error: string | undefined
    try {
      handoffDir = (await poolWrapupArm({ terminalId: pane.terminalId, spawnId, sessionId, cycleKey })).handoffDir
    } catch (e) {
      error = String(e)
    }
    const r = store.get(pane.terminalId)
    // The pane respawned, left the pool, was paused or started a cycle meanwhile.
    if (r === undefined || r.phase !== 'idle' || r.paused || getTerminalSpawnId(pane.terminalId) !== spawnId) {
      if (handoffDir !== undefined) void poolWrapupDisarm(pane.terminalId).catch(() => {})
      return
    }
    // No folder (refused root, disk error): no notice, but the rotation still
    // goes ahead without handoffs — SWA-114's undelivered-notice fallback.
    if (error !== undefined) devLog('pool-wrapup.arm-failed', { terminalId: pane.terminalId, error }, 'warn')
    if (handoffDir !== undefined) armed.add(pane.terminalId)
    const moved = store.setPhase(pane.terminalId, 'preparing', {
      trigger: 'threshold',
      cycleKey,
      lastNoticeCycle: cycleKey,
      sessionId,
      spawnId,
      fromAccount: pane.account,
      handoffDir,
      handoffs: handoffDir === undefined ? 'none' : undefined,
      stuck: undefined
    })
    const hit = early.get(pane.terminalId)
    early.delete(pane.terminalId)
    if (moved && hit !== undefined) noteHookDelivery(pane.terminalId, hit.cycleKey, hit.atMs)
  } finally {
    arming.delete(pane.terminalId)
  }
}

function deliverByPrompt(terminalId: string): void {
  const r = usePoolRotationStore.getState().get(terminalId)
  if (r?.cycleKey === undefined || r.spawnId === undefined) return
  const { cycleKey, spawnId } = r
  const settle = (): void => void delivering.delete(terminalId)
  const cancel = deliverHandoffBrief(
    terminalId,
    getTerminalGeneration(terminalId),
    '',
    {
      held: () => {},
      delivered: (at) => {
        settle()
        const cur = usePoolRotationStore.getState().get(terminalId)
        if (cur?.phase === 'preparing' && cur.cycleKey === cycleKey && cur.noticeAt === undefined) {
          // 'written' = handoffs were asked for; SWA-115 names the folder only then.
          usePoolRotationStore.getState().patch(terminalId, { noticeAt: at, noticeVia: 'prompt', handoffs: 'written' })
        }
      },
      // Enter withheld (user typed, prompt appeared): the notice sits in the
      // box unsent; SWA-114 proceeds via its undelivered fallback.
      pasted: (reason) => {
        settle()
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
      // Checked right before the paste: the user may have paused (or the
      // cycle ended) while the delivery waited for the box. `null` = write
      // nothing; the tick disarms the slot once the phase left `preparing`.
      beforePaste: () => {
        const cur = usePoolRotationStore.getState().get(terminalId)
        if (cur?.phase !== 'preparing' || cur.paused || cur.cycleKey !== cycleKey || cur.noticeAt !== undefined) return Promise.resolve(null)
        return poolWrapupClaim(terminalId, spawnId, cycleKey)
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
  const pools = useAccountPoolStore.getState().pools
  for (const pane of panes.values()) {
    const pool = pools.find((p) => p.id === pane.poolId)
    if (pool === undefined) {
      // Pool deleted (or locked): its queued move must not run. The entry
      // itself stays — the pool list is empty until the first read at start,
      // and a persisted reset wait (SWA-115) ends on its own at due time.
      dropPoolPending(pane.terminalId)
      if (store.get(pane.terminalId)?.phase === 'waiting-idle') store.reset(pane.terminalId)
      continue
    }
    const r = store.ensure(pane.terminalId, pane.poolId, pane.account, now)
    // A prompt delivery for a cycle that ended (pause, cancel) stops here.
    if (delivering.has(pane.terminalId) && (r.phase !== 'preparing' || r.paused)) stopDelivery(pane.terminalId)
    // Delivered (either path took the slot) or given up: release it once.
    if (armed.has(pane.terminalId) && (r.phase !== 'preparing' || r.noticeAt !== undefined)) {
      armed.delete(pane.terminalId)
      if (r.noticeAt === undefined) void poolWrapupDisarm(pane.terminalId).catch(() => {})
    }
    if (r.phase === 'idle') {
      if (arming.has(pane.terminalId)) continue
      const spawnId = getTerminalSpawnId(pane.terminalId)
      const verdict = armVerdict({
        pool,
        account: pane.account,
        agentId: pane.agentId,
        sessionId: pane.sessionId,
        spawnId,
        rotation: r,
        usage: useAccountUsageStore.getState().byAccount[accountUsageKey(pool.provider, pane.account ?? undefined)],
        lookup: currentMemberLookup(pool),
        nowMs: now
      })
      if (verdict?.kind === 'stuck') {
        noteStuck(pane.terminalId, r, verdict)
        continue
      }
      // Below the threshold again, a member freed up, paused: no chip.
      if (r.stuck !== undefined) store.patch(pane.terminalId, { stuck: undefined })
      if (verdict?.kind === 'arm' && spawnId !== undefined && pane.sessionId !== undefined) {
        void arm(pane, verdict.cycleKey, spawnId, pane.sessionId)
      }
      continue
    }
    if (
      r.phase === 'preparing' &&
      r.trigger === 'threshold' &&
      r.handoffDir !== undefined &&
      r.noticeAt === undefined &&
      !r.paused &&
      !delivering.has(pane.terminalId) &&
      useAgentStateStore.getState().byId[pane.terminalId]?.state === 'idle'
    ) {
      deliverByPrompt(pane.terminalId)
    }
  }
}

/** Mount once in App: a tick every `HOLD_RECHECK_MS` and on agent-state
 *  changes, plus the hook path's delivery event. */
export function usePoolWrapupScheduler(): void {
  useEffect(() => {
    const unlisten = onPoolWrapup((e) => {
      stopDelivery(e.terminalId)
      if (!noteHookDelivery(e.terminalId, e.cycleKey, e.atMs) && arming.has(e.terminalId)) {
        early.set(e.terminalId, { cycleKey: e.cycleKey, atMs: e.atMs })
      }
    })
    usePoolRotationStore.getState().setHandlers({ paused: onPaused })
    const timer = window.setInterval(() => tickPoolWrapup(), HOLD_RECHECK_MS)
    const unsubscribe = useAgentStateStore.subscribe((cur, prev) => {
      for (const id of Object.keys(usePoolRotationStore.getState().byId)) {
        if (cur.byId[id] !== prev.byId[id]) {
          tickPoolWrapup()
          return
        }
      }
    })
    return () => {
      window.clearInterval(timer)
      unsubscribe()
      usePoolRotationStore.getState().setHandlers({ paused: undefined })
      void unlisten.then((fn) => fn())
    }
  }, [])
}
