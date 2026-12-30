import { create } from 'zustand'
import { usePendingSwitchStore } from './pending-switch-store'
import { canTransition, initialRotation, resetRotation, type MemberId, type PoolRotation, type RotationPhase } from '@/lib/pool-rotation'

/**
 * Per-pane rotation state (SWA-111), keyed by terminalId. In memory only:
 * the reset wait that must survive a restart (SWA-115) persists its own
 * entries by session id and re-adopts them here.
 *
 * The pane UI (SWA-116) calls the four actions; the runtimes that own the
 * behaviour register them with `setHandlers` (switch now / cancel wait need
 * the switch path and the wait timer, which live outside this store).
 */
export interface RotationHandlers {
  /** Skip the wrap-up and threshold wait; never interrupts a working turn. */
  switchNow?: (terminalId: string, expected?: MemberId) => void
  /** End a reset wait without resuming. */
  cancelWait?: (terminalId: string) => void
  /** SWA-119: a `preparing` cycle was ended by pause; the wrap-up runtime
   *  disarms the Rust slot now instead of on its next tick. */
  paused?: (terminalId: string) => void
}

export interface PoolRotationStore {
  byId: Record<string, PoolRotation>
  handlers: RotationHandlers
  get: (terminalId: string) => PoolRotation | undefined
  /** Creates the entry for a pooled pane if missing. */
  ensure: (terminalId: string, poolId: string, fromAccount: MemberId, now?: number) => PoolRotation
  patch: (terminalId: string, patch: Partial<PoolRotation>) => void
  /** Guarded by `canTransition`; returns whether the move happened. */
  setPhase: (terminalId: string, to: RotationPhase, patch?: Partial<PoolRotation>, now?: number) => boolean
  /** End of a cycle: back to idle, cross-cycle memory kept. */
  reset: (terminalId: string, fromAccount?: MemberId, now?: number) => void
  /** Pane closed or left its pool. */
  drop: (terminalId: string) => void
  setHandlers: (h: RotationHandlers) => void
  switchNow: (terminalId: string, expected?: MemberId) => void
  /** Skips the cycle's target, or `next` (the member the menu showed, SWA-116)
   *  when none is chosen yet. Never the pane's current account. */
  skipTarget: (terminalId: string, next?: MemberId) => void
  setPaused: (terminalId: string, paused: boolean) => void
  cancelWait: (terminalId: string) => void
}

export const usePoolRotationStore = create<PoolRotationStore>((set, get) => ({
  byId: {},
  handlers: {},
  get: (terminalId) => get().byId[terminalId],
  ensure: (terminalId, poolId, fromAccount, now = Date.now()) => {
    const cur = get().byId[terminalId]
    if (cur !== undefined && cur.poolId === poolId) return cur
    const next = initialRotation(poolId, fromAccount, now)
    set((s) => ({ byId: { ...s.byId, [terminalId]: next } }))
    return next
  },
  patch: (terminalId, patch) =>
    set((s) => {
      const cur = s.byId[terminalId]
      return cur === undefined ? s : { byId: { ...s.byId, [terminalId]: { ...cur, ...patch } } }
    }),
  setPhase: (terminalId, to, patch = {}, now = Date.now()) => {
    const cur = get().byId[terminalId]
    if (cur === undefined || !canTransition(cur.phase, to)) return false
    set((s) => ({ byId: { ...s.byId, [terminalId]: { ...cur, ...patch, phase: to, phaseAt: now } } }))
    return true
  },
  reset: (terminalId, fromAccount, now = Date.now()) =>
    set((s) => {
      const cur = s.byId[terminalId]
      return cur === undefined ? s : { byId: { ...s.byId, [terminalId]: resetRotation(cur, now, fromAccount === undefined ? cur.fromAccount : fromAccount) } }
    }),
  drop: (terminalId) =>
    set((s) => {
      if (!(terminalId in s.byId)) return s
      const { [terminalId]: _gone, ...rest } = s.byId
      return { byId: rest }
    }),
  setHandlers: (h) => set((s) => ({ handlers: { ...s.handlers, ...h } })),
  switchNow: (...args) => get().handlers.switchNow?.(...args),
  skipTarget: (terminalId, next) => {
    const cur = get().byId[terminalId]
    const member = cur?.target !== undefined ? cur.target : next
    if (cur === undefined || member === undefined || cur.skipped.includes(member)) return
    get().patch(terminalId, { skipped: [...cur.skipped, member], target: undefined, confirmedTarget: undefined })
  },
  // Pausing while the wrap-up notice is armed or out ends that cycle: a
  // paused pane must not be moved, so the notice would only make the agent
  // write handoffs for nothing. Keep an uncommitted move suspended and
  // revoke any in-flight copy. An applied move still needs to finish.
  // SWA-119: the cycle's notice is forgotten (`lastNoticeCycle`), or a
  // resume in the same window would never notify or rotate again, and the
  // armed slot goes at once (`handlers.paused`) rather than up to one tick
  // later, when the agent's next tool call could still take it.
  setPaused: (terminalId, paused) => {
    get().patch(terminalId, { paused })
    const cur = get().byId[terminalId]
    if (paused && cur?.phase === 'waiting-idle') {
      const pending = usePendingSwitchStore.getState()
      if (pending.byId[terminalId]?.source === 'pool') pending.drop(terminalId)
    }
    if (!paused || cur?.phase !== 'preparing') return
    get().reset(terminalId)
    // Only this cycle's own notice: a hard-limit or Switch-now cycle never
    // armed one, and an earlier threshold notice stays spent.
    if (cur.cycleKey !== undefined && cur.lastNoticeCycle === cur.cycleKey) get().patch(terminalId, { lastNoticeCycle: undefined })
    get().handlers.paused?.(terminalId)
  },
  cancelWait: (terminalId) => get().handlers.cancelWait?.(terminalId)
}))
