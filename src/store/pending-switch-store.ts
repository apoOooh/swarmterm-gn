import { create } from 'zustand'
import type { PendingSwitch, SwitchHold } from '@/lib/account-switch'

/**
 * Queued subscription switches (SWA-110), keyed by terminalId. Outside the
 * layout tree and outside React so a switch survives workspace changes and
 * pane remounts; deliberately in memory only — after an app restart the
 * pane is a new process and the user picks again.
 *
 * `hold` is the runner's latest verdict, kept here only so the pane header
 * can explain the wait. `error` is the last failed switch of a pane, shown
 * on the pane until the next pick or a dismiss.
 */
export interface PendingSwitchStore {
  recovery: Record<string, 'restarting' | 'copying' | 'resuming' | 'attention'>
  setRecovery: (id: string, phase?: PendingSwitchStore['recovery'][string]) => void
  byId: Record<string, PendingSwitch>
  hold: Record<string, SwitchHold | null>
  error: Record<string, string>
  /** Extra env for the ONE respawn a switch triggers (resume without the
   *  CLI's question); taken by the pane's respawn effect. */
  respawnEnv: Record<string, Record<string, string>>
  queue: (p: PendingSwitch, hold: SwitchHold | null) => void
  setHold: (terminalId: string, hold: SwitchHold | null) => void
  drop: (terminalId: string) => void
  fail: (terminalId: string, error: string) => void
  showError: (terminalId: string, error: string) => void
  dismissError: (terminalId: string) => void
  setRespawnEnv: (terminalId: string, env: Record<string, string> | undefined) => void
  takeRespawnEnv: (terminalId: string) => Record<string, string> | undefined
}

const without = <T>(map: Record<string, T>, key: string): Record<string, T> => {
  if (!(key in map)) return map
  const next = { ...map }
  delete next[key]
  return next
}

export const usePendingSwitchStore = create<PendingSwitchStore>((set, get) => ({
  recovery: {},
  setRecovery: (id, phase) => set(s => ({
    recovery: phase ? { ...s.recovery, [id]: phase } : without(s.recovery, id)
  })),
  byId: {},
  hold: {},
  error: {},
  respawnEnv: {},

  queue: (p, hold) =>
    set((s) => ({
      byId: { ...s.byId, [p.terminalId]: p },
      recovery: without(s.recovery, p.terminalId),
      hold: { ...s.hold, [p.terminalId]: hold },
      error: without(s.error, p.terminalId),
      respawnEnv: without(s.respawnEnv, p.terminalId)
    })),

  setHold: (terminalId, hold) =>
    set((s) => (s.hold[terminalId] === hold || !(terminalId in s.byId) ? s : { hold: { ...s.hold, [terminalId]: hold } })),

  drop: (terminalId) =>
    set((s) => ({ byId: without(s.byId, terminalId), hold: without(s.hold, terminalId) })),


  fail: (terminalId, error) =>
    set((s) => ({
      byId: without(s.byId, terminalId),
      hold: without(s.hold, terminalId),
      error: { ...s.error, [terminalId]: error },
      respawnEnv: without(s.respawnEnv, terminalId)
    })),

  showError: (terminalId, error) => set((s) => ({ error: { ...s.error, [terminalId]: error } })),
  dismissError: (terminalId) => set((s) => ({ error: without(s.error, terminalId) })),

  setRespawnEnv: (terminalId, env) =>
    set((s) => ({ respawnEnv: env === undefined ? without(s.respawnEnv, terminalId) : { ...s.respawnEnv, [terminalId]: env } })),

  takeRespawnEnv: (terminalId) => {
    const env = get().respawnEnv[terminalId]
    if (env !== undefined) set((s) => ({ respawnEnv: without(s.respawnEnv, terminalId) }))
    return env
  }
}))
