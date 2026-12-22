import {
  getRemoteInput, getRemoteScreen, getTerminalDraftInfo, getTerminalSpawnId, getTerminalStatus,
} from '@/lib/terminal-registry'
import { holdsPaste } from '@/lib/remote-input'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import { writeTerminalChecked } from '@/tauri/terminal'
import { random } from './channel'
import { sleep } from './clock'
import {
  checkAlive, liveField, markPaste, messageBody, requireDrawn, sending, SENT, unconfirmed, within, WRITE_MS, type Destination,
} from './delivery'
import { DeliveryError, stopDelivery, type Reason } from './delivery-error'
import { reasonCode } from './reason'
import type { PaneAnyway, Request, Response } from './protocol'

// A CLI can draw its message field in a way this version cannot read. That
// must not lock the pane: the user looks at the screen on the phone and
// decides. Nothing here proves the field. Everything else stays pinned.

const typing = useTerminalTypingStore.getState
/** A redraw can hide the field for a frame. */
const UNREAD_MS = 1500
const offers = new Map<string, PaneAnyway & { key: string; since: number }>()

/** Something is known to wait for a decision, so an Enter could make it. */
function asking(tid: string) {
  const screen = getRemoteScreen(tid)
  return !screen || screen.approval || screen.held?.kind === 'request' || !!getRemoteInput(tid)?.question
}

/** The agent runs, but nothing on its screen is a known message field. */
function unreadable(tid: string) {
  if (getTerminalStatus(tid).kind !== 'running' || asking(tid) || liveField(tid)) return false
  const input = getRemoteInput(tid)
  const held = getRemoteScreen(tid)?.held
  // Codex's transcript view is known, takes no message and closes with Esc.
  return input?.input === 'wait' && !input.list && !!held && !held.quit
}

export function paneForce(tid: string, generation: string, starting: boolean): PaneAnyway | undefined {
  const paste = unconfirmed.get(tid)
  const spawn = getTerminalSpawnId(tid)
  const own = paste?.spawn === spawn && !paste?.entered
  const key = JSON.stringify([generation, spawn, own, typing().inputRev[tid]])
  let offer = offers.get(tid)
  // Another delivery is running. Its interim screens decide nothing.
  if (sending.has(tid)) return
  if (starting || !unreadable(tid)) {
    offers.delete(tid)
    return
  }
  if (offer?.key !== key) offers.set(tid, offer = { key, id: random(), since: Date.now(), ...(own ? { own } : {}) })
  if (Date.now() - offer.since < UNREAD_MS) return
  return { id: offer.id, ...(offer.own ? { own: true as const } : {}) }
}

export function clearForce() {
  offers.clear()
}

/** Paste and press Enter without proof of the field, after the user saw the
 * screen. Text of ours that may be there already only gets the Enter. */
export async function deliverForced(q: Request, d: Destination): Promise<Response> {
  const { tid, spawn } = d
  if (sending.has(tid)) stopDelivery('busy')
  const offer = offers.get(tid)
  if (!offer || q.anyway !== offer.id || q.confirmed !== true || !!offer.own !== (q.op === 'draft.send')) stopDelivery('stale')
  sending.add(tid)
  const inTime = within(WRITE_MS)
  const rev = typing().inputRev[tid]
  let stamp: number | undefined
  let attempted: Reason | undefined
  const dialog = () => getRemoteScreen(tid)?.held?.kind === 'dialog'
  const wasDialog = dialog()
  function check() {
    try {
      d.current()
    } catch {
      stopDelivery('gone')
    }
    if (asking(tid)) stopDelivery('held')
    const info = getTerminalDraftInfo(tid)
    if (getTerminalStatus(tid).kind !== 'running' || !info) stopDelivery('inactive')
    if (info.composing) stopDelivery('composing')
    if (typing().inputRev[tid] !== rev || (stamp !== undefined && typing().lastKeyAt[tid] !== stamp)) stopDelivery('input')
    if (!info.bracketed) stopDelivery('pasteMode')
  }
  /** The offer still stands: with a readable field the normal way is safer. */
  function ready() {
    check()
    if (offers.get(tid) !== offer || !unreadable(tid)) stopDelivery('stale')
  }
  async function settle() {
    await checkAlive(tid)
    await requireDrawn(tid)
  }
  try {
    ready()
    const pending = unconfirmed.get(tid)
    let body = pending?.body ?? ''
    let paste = !offer.own
    if (paste) {
      const next = await messageBody(q, d, ready)
      // Its Enter was pressed and nothing showed that it worked.
      paste = !(pending?.spawn === spawn && pending.body === next.body)
      body = next.body
      if (paste) {
        await settle()
        ready()
        if (!inTime()) stopDelivery('late')
        stamp = markPaste(tid)
        unconfirmed.set(tid, { spawn, body })
        attempted = 'pasted'
        await writeTerminalChecked(tid, spawn, '\x1b[200~' + body + next.suffix + '\x1b[201~')
        const drawing = within(1500)
        do await sleep(80); while (drawing() && !shows(body))
      }
    }
    await settle()
    if (paste) {
      check()
      // The user has not seen this one.
      if (dialog() && !wasDialog && !shows(body)) stopDelivery('held')
    } else ready()
    if (!inTime()) stopDelivery('late')
    attempted = 'submitted'
    unconfirmed.set(tid, { spawn, body, entered: true })
    await writeTerminalChecked(tid, spawn, '\r')
    const waiting = within(3000)
    do {
      await sleep(80)
      if (!getRemoteInput(tid)?.composer?.empty) continue
      unconfirmed.delete(tid)
      if (typing().inputRev[tid] === rev) typing().clearTyping(tid)
      return { id: q.id, note: SENT }
    } while (waiting())
    stopDelivery(shows(body) ? 'unsubmitted' : 'unseen')
  } catch (error) {
    const reason = error instanceof DeliveryError ? error.reason : 'gone'
    if (!attempted) {
      if (error instanceof DeliveryError || reasonCode(error)) throw error
      stopDelivery('gone')
    }
    if (reason === 'unsubmitted' || reason === 'unseen') throw error
    stopDelivery(attempted === 'pasted' && reason === 'held' ? 'covered' : attempted, reason)
  } finally {
    offers.delete(tid)
    sending.delete(tid)
  }

  function shows(body: string) {
    const field = getRemoteInput(tid, body)?.composer
    return !!field && holdsPaste(field, body)
  }
}

const unread: Partial<Record<Reason, Reason>> = { held: 'unread', covered: 'unproven', hidden: 'unseen' }

/** Say that a menu is open only if one was recognised. */
export async function honest<T>(tid: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    const reason = error instanceof DeliveryError ? unread[error.reason] : undefined
    if (!reason || asking(tid) || getRemoteScreen(tid)?.held?.kind === 'dialog') throw error
    const { check, reason: was } = error as DeliveryError
    stopDelivery(reason, check ?? was)
  }
}
