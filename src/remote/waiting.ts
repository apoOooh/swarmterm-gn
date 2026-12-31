import { onAgentQuestion, useAgentStateStore } from '@/store/agent-state-store'
import { waitingEvent } from './waiting-event'
import { getRemoteScreen, getQuestionScreen, getTerminalGeneration, getTerminalStatus, subscribeTerminalStatus } from '@/lib/terminal-registry'
import { later } from './clock'
import { notifyPhone, settlePhone } from './desktop'

/** Long enough to answer at the PC, and for a question that resolves itself. */
export const WAITING_MS = 10000

/**
 * Notifies the phone once when an agent keeps waiting for an answer. The
 * focused pane counts too: its user may have left with the window open.
 */
export function watchWaiting(
  notify: (tid: string) => void = tid => {
    let event = 'other'
    try {
      const current = getRemoteScreen(tid)
      const held = current?.held
      const rows = held && !held.review && held.kind !== 'other' ? JSON.parse(held.view) : []
      event = waitingEvent(Array.isArray(rows) && rows.every(r => typeof r === 'string') ? rows.join('\n') : '',
        !!getQuestionScreen(tid), !!held && !held.review && (held.kind === 'request' || current?.requestedAt !== undefined))
    } catch { /* A terminal can retire as the wait timer fires. */ }
    notifyPhone('waiting', tid, { event })
  },
  settle: (tid: string) => void = tid => settlePhone('waiting', tid),
) {
  const pending = new Map<string, () => void>()
  const notified = new Map<string, () => void>()
  function finish(id: string) {
    pending.get(id)?.()
    pending.delete(id)
    notified.get(id)?.()
    if (notified.delete(id)) settle(id)
  }
  function begin(id: string) {
    const generation = getTerminalGeneration(id)
    if (generation === undefined) return
    // A respawn of the same agent can skip the exited status entirely.
    const ended = () => {
      const { kind } = getTerminalStatus(id)
      return kind === 'exited' || kind === 'error' || generation !== getTerminalGeneration(id)
    }
    pending.set(id, later(() => {
      pending.delete(id)
      if (ended()) return
      // Exit also publishes unknown. A second unknown won't update the
      // store, so listen for the actual process exit independently.
      notified.set(id, subscribeTerminalStatus(id, () => {
        if (ended()) finish(id)
      }))
      notify(id)
    }, WAITING_MS))
  }
  const unsubscribe = onAgentQuestion(id => {
    if (!pending.has(id) && !notified.has(id)) return
    finish(id)
    if (useAgentStateStore.getState().byId[id]?.state === 'blocked') begin(id)
  })
  const stop = useAgentStateStore.subscribe(({ byId }, prev) => {
    if (byId === prev.byId) return
    for (const id of pending.keys()) if (byId[id]?.state !== 'blocked') finish(id)
    for (const id of notified.keys()) {
      const state = byId[id]?.state
      if (state !== 'blocked' && state !== 'unknown') finish(id)
    }
    for (const [id, { state }] of Object.entries(byId)) {
      if (state === 'blocked' && prev.byId[id]?.state !== 'blocked' && !notified.has(id)) begin(id)
    }
  })
  return () => {
    stop()
    unsubscribe()
    for (const cancel of pending.values()) cancel()
    for (const unlisten of notified.values()) unlisten()
  }
}
