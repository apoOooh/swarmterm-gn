import { onAgentQuestion, useAgentStateStore } from '@/store/agent-state-store'
import { later } from './clock'
import { notifyPhone, settlePhone } from './desktop'

/** Long enough to answer at the PC, and for a question that resolves itself. */
export const WAITING_MS = 10000

/**
 * Notifies the phone once when an agent keeps waiting for an answer. The
 * focused pane counts too: its user may have left with the window open.
 */
export function watchWaiting(
  notify: (tid: string) => void = tid => void notifyPhone('waiting', tid),
  settle: (tid: string) => void = tid => settlePhone('waiting', tid),
) {
  const timers = new Map<string, () => void>()
  const notified = new Set<string>()
  function begin(id: string) {
    timers.get(id)?.()
    if (notified.delete(id)) settle(id)
    timers.set(id, later(() => {
      notified.add(id)
      notify(id)
    }, WAITING_MS))
  }
  const unsubscribe = onAgentQuestion(id => {
    if (timers.has(id)) begin(id)
  })
  const stop = useAgentStateStore.subscribe(({ byId }, prev) => {
    if (byId === prev.byId) return
    for (const [id, cancel] of timers) {
      if (byId[id]?.state === 'blocked') continue
      cancel()
      timers.delete(id)
      if (notified.delete(id)) settle(id)
    }
    for (const [id, { state }] of Object.entries(byId)) {
      // The timer stays in the map after it fired, so one wait never notifies twice.
      if (state === 'blocked' && prev.byId[id]?.state !== 'blocked') begin(id)
    }
  })
  return () => {
    stop()
    unsubscribe()
    for (const cancel of timers.values()) cancel()
  }
}
