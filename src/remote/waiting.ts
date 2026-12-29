import { useAgentStateStore } from '@/store/agent-state-store'
import { later } from './clock'
import { notifyPhone, settlePhone } from './desktop'

/** Long enough to answer at the PC, and for a question that resolves itself. */
export const WAITING_MS = 10000

/**
 * Notifies the phone once when an agent keeps waiting for an answer. The
 * focused pane counts too: its user may have left with the window open.
 */
export function watchWaiting(
  notify: () => void = () => void notifyPhone('waiting'),
  settle: () => void = () => settlePhone('waiting'),
) {
  const timers = new Map<string, () => void>()
  const notified = new Set<string>()
  const stop = useAgentStateStore.subscribe(({ byId }, prev) => {
    if (byId === prev.byId) return
    for (const [id, cancel] of timers) {
      if (byId[id]?.state === 'blocked') continue
      cancel()
      timers.delete(id)
      if (notified.delete(id) && !notified.size) settle()
    }
    for (const [id, { state }] of Object.entries(byId)) {
      // The timer stays in the map after it fired, so one wait never notifies twice.
      if (state === 'blocked' && prev.byId[id]?.state !== 'blocked') timers.set(id, later(() => {
        notified.add(id)
        notify()
      }, WAITING_MS))
    }
  })
  return () => {
    stop()
    for (const cancel of timers.values()) cancel()
  }
}
