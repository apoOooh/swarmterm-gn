import { getRemoteInput, getTerminalSpawnId } from '@/lib/terminal-registry'
import { holdsPaste } from '@/lib/remote-input'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import { writeTerminalChecked } from '@/tauri/terminal'
import { random } from './channel'
import { sleep } from './clock'
import {
  accepted, checkAlive, claim, isSending, liveField, readField, requireDrawn, unconfirmed, within, WRITE_MS, type PaneTarget,
} from './delivery'
import { DeliveryError, stopDelivery } from './delivery-error'
import type { PaneDraft, Request, Response } from './protocol'

// Unsent text in the agent's message field blocks every message. The phone
// can submit or remove it, so nobody has to walk to the PC for that.

const typing = useTerminalTypingStore.getState
/** Somebody at the PC is still writing. Do not offer to send it for them. */
const WRITING_MS = 3000
const drafts = new Map<string, { key: string; id: string }>()

export function paneDraft(tid: string, generation: string): PaneDraft | undefined {
  const known = liveField(tid)
  const field = isSending(tid) ? undefined : known ?? getRemoteInput(tid)?.list
  const writing = typing().dirty[tid] && Date.now() - (typing().lastKeyAt[tid] ?? 0) < WRITING_MS && !unconfirmed.has(tid)
  if (field?.empty) unconfirmed.delete(tid)
  if (!field || field.empty || writing) {
    drafts.delete(tid)
    return
  }
  const key = JSON.stringify([generation, field.text])
  let draft = drafts.get(tid)
  if (draft?.key !== key) drafts.set(tid, draft = { key, id: random() })
  const paste = unconfirmed.get(tid)
  const own = !!paste && paste.spawn === getTerminalSpawnId(tid) && holdsPaste(field, paste.body)
  return { id: draft.id, ...(own ? { own: true as const } : {}), ...(known ? {} : { list: true as const }) }
}

export function clearDrafts() {
  drafts.clear()
}

/** Send or clear exactly the text the phone was told about. */
export async function finishDraft(q: Request, { tid, spawn, generation, guard }: PaneTarget): Promise<Response> {
  // Ctrl+U and Ctrl+K choose nothing in a list.
  const text = () => readField(tid, undefined, q.op === 'draft.clear')
  function check() {
    guard()
    text()
    const draft = paneDraft(tid, generation)
    if (!draft || q.draft !== draft.id) stopDelivery('left')
    if (!draft.own && q.confirmed !== true) stopDelivery('left')
  }
  const inTime = within(WRITE_MS)
  if (isSending(tid)) stopDelivery('busy')
  check()
  await checkAlive(tid)
  await requireDrawn(tid)
  check()
  if (!inTime()) stopDelivery('late')
  const release = claim(tid)
  const rev = typing().inputRev[tid]
  let written = false
  try {
    if (q.op === 'draft.send') {
      const command = readField(tid).text.trim().startsWith('/')
      written = true
      await writeTerminalChecked(tid, spawn, '\r')
      await accepted(tid, ({ composer }) => !!composer && !composer.empty && typing().inputRev[tid] === rev, !command)
    } else {
      // Ctrl+U removes up to the start of a line, then the line break before
      // it. Ctrl+K does the same behind the cursor. Neither interrupts a turn
      // or leaves the CLI, unlike Ctrl+C and Esc.
      let last: string | undefined
      // Where equal lines scroll in, a key can work and change nothing here.
      let unchanged = 0
      let key = '\x15'
      for (let field = text(); !field.empty; field = text()) {
        guard()
        if (typing().inputRev[tid] !== rev) stopDelivery('input')
        unchanged = field.text === last ? unchanged + 1 : 0
        if (unchanged === 3) {
          if (key === '\x0b') stopDelivery('uncleared')
          key = '\x0b'
          unchanged = 0
        }
        if (!inTime()) stopDelivery('uncleared')
        last = field.text
        written = true
        // Only Backspace leaves the CLI's empty shell field.
        await writeTerminalChecked(tid, spawn, field.text.trim() === '!' ? '\x7f' : key)
        const drawing = within(300)
        do await sleep(60); while (drawing() && text().text === last)
        await requireDrawn(tid)
      }
    }
    unconfirmed.delete(tid)
    if (typing().inputRev[tid] === rev) typing().clearTyping(tid)
    return { id: q.id, note: q.op === 'draft.send' ? 'Sent to pane' : 'Message field cleared' }
  } catch (error) {
    const reason = error instanceof DeliveryError ? error.reason : undefined
    if (reason && written && q.op === 'draft.clear') stopDelivery('uncleared', reason)
    if (reason) throw error
    stopDelivery(!written ? 'gone' : q.op === 'draft.send' ? 'submitted' : 'uncleared')
  } finally {
    release()
  }
}
