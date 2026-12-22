import { getRemoteInput, getRemoteScreen, getTerminalDraftInfo, getTerminalStatus } from '@/lib/terminal-registry'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import { writeTerminalChecked } from '@/tauri/terminal'
import { random } from './channel'
import { checkAlive, claim, requireDrawn, type PaneTarget } from './delivery'
import { stopDelivery } from './delivery-error'
import type { Pane, Request, Response } from './protocol'

// A capability refers to the displayed queue in this exact turn. Never send
// terminal text to the inventory or accept a shortcut from the phone.
type Entry = { id: string; key: string; used?: boolean }
const queues = new Map<string, Entry>()

export function clearQueues() {
  queues.clear()
}

function current(tid: string, generation: string) {
  const input = getRemoteInput(tid)
  const queue = input?.queue
  if (!queue || !input.composer?.empty) {
    queues.delete(tid)
    return
  }
  const screen = getRemoteScreen(tid)
  const state = useAgentStateStore.getState().byId[tid]
  const revision = useTerminalTypingStore.getState().inputRev[tid]
  const key = JSON.stringify([generation, state?.sinceMs, revision, queue.view])
  let entry = queues.get(tid)
  if (entry?.key !== key) queues.set(tid, entry = { id: random(), key })
  const info = getTerminalDraftInfo(tid)
  const steer = !entry.used && state?.state === 'working' && screen && !screen.menu && !screen.held &&
    screen.requestedAt === undefined && info && !info.composing && getTerminalStatus(tid).kind === 'running'
  return { entry, count: queue.count, shortcut: steer ? queue.shortcut : undefined }
}

export function paneQueue(tid: string, generation: string): Pane['cliQueue'] {
  const queue = current(tid, generation)
  if (!queue) return
  return { id: queue.entry.id, count: queue.count, ...(queue.shortcut ? { steer: true as const } : {}) }
}

export async function steerQueue(q: Request, { tid, spawn, generation, guard }: PaneTarget): Promise<Response> {
  if (q.confirmed !== true || !q.queue) stopDelivery('stale')
  function check() {
    guard()
    const live = current(tid, generation)
    if (!live?.shortcut || live.entry.id !== q.queue) stopDelivery('stale')
    return live
  }
  check()
  const release = claim(tid)
  try {
    await checkAlive(tid)
    await requireDrawn(tid)
    const { entry, shortcut } = check()
    entry.used = true
    try {
      await writeTerminalChecked(tid, spawn, shortcut === 'claude' ? '\x18\x13' : '\x1b')
    } catch {
      stopDelivery('key')
    }
    return { id: q.id, note: 'Sent the queue shortcut. Check Live output for the result.' }
  } finally {
    release()
  }
}
