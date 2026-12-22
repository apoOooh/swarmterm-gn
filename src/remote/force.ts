import {
  getRemoteInput, getRemoteScreen, getTerminalDraftInfo, getTerminalSpawnId, getTerminalStatus, readScreenText,
} from '@/lib/terminal-registry'
import { holdsPaste } from '@/lib/remote-input'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import { writeTerminalChecked } from '@/tauri/terminal'
import { random } from './channel'
import { sleep } from './clock'
import {
  checkAlive, claim, isSending, liveField, markPaste, messageBody, ownField, requireDrawn, SENT, unconfirmed, within,
  WRITE_MS, type Destination,
} from './delivery'
import { DeliveryError, stopDelivery, type Reason } from './delivery-error'
import { reasonCode } from './reason'
import type { PaneAnyway, Request, Response } from './protocol'

// No state may block the phone out of a pane. When the PC cannot prove the
// message field, or refused a message, the user looks at the screen on the
// phone and decides. Nothing here proves the field. The pane, its session and
// process stay pinned, and a recognised menu or approval is never typed into:
// Esc closes it first.

const typing = useTerminalTypingStore.getState
/** A redraw can hide the field for a frame. */
const UNREAD_MS = 1500
const offers = new Map<string, PaneAnyway & { key: string; since: number; view: string }>()
/** Panes whose last message was refused, by process. */
const refusals = new Map<string, string>()
/** Escape is a keypress, never evidence that a decision has closed. */
function decisionOpen(tid: string) {
  const screen = getRemoteScreen(tid)
  if (!screen || screen.requestedAt !== undefined || screen.menu) return true
  return !!screen.held && (screen.held.kind !== 'other' || !!screen.held.quit)
}

export function paneForce(tid: string, generation: string, starting: boolean): PaneAnyway | undefined {
  // The interim screens of a delivery decide nothing.
  if (isSending(tid)) return
  const spawn = getTerminalSpawnId(tid)
  const field = liveField(tid)
  const refused = !!spawn && refusals.get(tid) === spawn
  if ((field || starting) && !refused || getTerminalStatus(tid).kind !== 'running' || decisionOpen(tid)) {
    offers.delete(tid)
    return
  }
  const paste = unconfirmed.get(tid)
  const own = paste?.spawn === spawn && !paste?.entered && (!field || !!ownField(tid))
  const key = JSON.stringify([generation, spawn, own])
  const view = readScreenText(tid, true)
  if (!view.trim()) {
    offers.delete(tid)
    return
  }
  let offer = offers.get(tid)
  if (offer?.key !== key || offer.view !== view) offers.set(tid, offer = { key, view, id: random(), since: Date.now() })
  if (!refused && Date.now() - offer.since < UNREAD_MS) return
  if (own) offer.own = true
  return { id: offer.id, ...(own ? { own } : {}), ...(field ? { refused: true as const } : {}) }
}

export function clearForce() {
  offers.clear()
  refusals.clear()
}

/** Paste and press Enter without proof of the field, after the user saw the
 * screen. Text of ours that may be there already only gets the Enter. */
export async function deliverForced(q: Request, d: Destination): Promise<Response> {
  const { tid, spawn } = d
  if (isSending(tid)) stopDelivery('busy')
  const offer = offers.get(tid)
  if (!offer || q.anyway !== offer.id || q.confirmed !== true || !!offer.own !== (q.op === 'draft.send')) stopDelivery('stale')
  const release = claim(tid)
  const inTime = within(WRITE_MS)
  const rev = typing().inputRev[tid]
  let stamp: number | undefined
  let attempted: Reason | undefined
  const shows = (body: string) => {
    const field = getRemoteInput(tid, body)?.composer
    return !!field && holdsPaste(field, body)
  }
  function check() {
    try {
      d.current()
    } catch {
      stopDelivery('gone')
    }
    // On a queued-only screen Enter can interrupt and submit other messages.
    // After a paste the new queue alone cannot identify which text it took.
    if (getRemoteInput(tid)?.queue) stopDelivery(attempted ? 'submitted' : 'stale')
    if (decisionOpen(tid)) stopDelivery('held')
    if (offers.get(tid) !== offer || (!attempted && readScreenText(tid, true) !== offer!.view)) stopDelivery('stale')
    if (getTerminalStatus(tid).kind !== 'running') stopDelivery('inactive')
    if (typing().inputRev[tid] !== rev || (stamp !== undefined && typing().lastKeyAt[tid] !== stamp)) stopDelivery('input')
    if (!inTime()) stopDelivery('late')
  }
  async function settle() {
    // Text for an agent must never reach the shell behind it.
    await checkAlive(tid)
    await requireDrawn(tid)
    check()
  }
  try {
    check()
    const pending = unconfirmed.get(tid)
    let body = pending?.body ?? ''
    if (offer.own) {
      await settle()
      if (getRemoteInput(tid)?.composer?.empty) stopDelivery('stale')
    } else {
      const next = await messageBody(q, d, check)
      body = next.body
      await settle()
      // After an Enter without proof the same text may still be there.
      if (pending?.spawn !== spawn || pending.body !== body || getRemoteInput(tid)?.composer?.empty) {
        // Without safe paste a line break would send the text in pieces.
        const [start, text, end] = getTerminalDraftInfo(tid)?.bracketed
          ? ['\x1b[200~', body, '\x1b[201~'] : ['', body.replace(/\r+/g, ' '), '']
        stamp = markPaste(tid)
        unconfirmed.set(tid, { spawn, body })
        attempted = 'pasted'
        await writeTerminalChecked(tid, spawn, start + text + next.suffix + end)
        const drawing = within(1500)
        do await sleep(80); while (drawing() && !shows(body))
        await settle()
      }
    }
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
    if (!attempted) {
      if (error instanceof DeliveryError || reasonCode(error)) throw error
      stopDelivery('gone')
    }
    const reason = error instanceof DeliveryError ? error.reason : 'gone'
    if (reason === 'unsubmitted' || reason === 'unseen' || reason === 'submitted') throw error
    stopDelivery(attempted === 'pasted' && reason === 'held' ? 'covered' : attempted, reason)
  } finally {
    offers.delete(tid)
    release()
  }
}

const unread: Partial<Record<Reason, Reason>> = { held: 'unread', covered: 'unproven', hidden: 'unseen' }
/** Refusals that trying again may not get past, although nothing was sent. */
const REFUSED: readonly Reason[] = [
  'inactive', 'draft', 'unread', 'composing', 'input', 'stale', 'late', 'pasteMode', 'unproven', 'left', 'uncleared', 'unsubmitted',
]

/** Run a delivery. Says that a menu is open only if one was recognised, and
 * remembers a refusal so that the phone can offer to send anyway. */
export async function honest(q: Request, tid: string, run: () => Promise<Response>): Promise<Response> {
  const message = q.op === 'prompt.send' || q.op === 'draft.send' || q.op === 'draft.clear'
  const submitting = q.op === 'prompt.send' || q.op === 'draft.send'
  const previous = submitting ? getRemoteInput(tid)?.queue?.view : undefined
  try {
    const reply = await run()
    if (message && !reply.waitingForInput) refusals.delete(tid)
    if (submitting && !reply.waitingForInput && !reply.error) {
      const queued = getRemoteInput(tid)?.queue
      if (queued && queued.view !== previous) return { ...reply, queued: true, note: 'Queued in the CLI.' }
    }
    return reply
  } catch (error) {
    if (!(error instanceof DeliveryError)) throw error
    const screen = getRemoteScreen(tid)
    const menu = screen?.requestedAt !== undefined || (!!screen?.held && screen.held.kind !== 'other')
    const reason = (!menu && unread[error.reason]) || error.reason
    const spawn = getTerminalSpawnId(tid)
    // "Send it" for text the PC can read comes first.
    const readable = q.op === 'prompt.send' && reason === 'unsubmitted'
    if (message && spawn && !readable && REFUSED.includes(reason)) refusals.set(tid, spawn)
    if (reason === error.reason) throw error
    stopDelivery(reason, error.check ?? error.reason)
  }
}
