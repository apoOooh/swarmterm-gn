import {
  getRemoteInput,
  getRemoteScreen,
  getTerminalAgentId,
  getTerminalDraftInfo,
  getTerminalSpawnId,
  getTerminalStatus,
  resetTerminalInputSegment,
  terminalDrawn,
} from '@/lib/terminal-registry'
import { canReadBack, holdsPaste, type Composer, type RemoteInput } from '@/lib/remote-input'
import { sanitizePromptText } from '@/lib/prompt-sanitize'
import { SUBMIT_DELAY_MS } from '@/lib/war-room-delivery'
import { sleep } from './clock'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import { isTerminalAgentAlive, writeTerminalChecked } from '@/tauri/terminal'
import { MAX_PROMPT_LENGTH, type Pane, type Request, type Response } from './protocol'
import type { FileTarget } from '@/tauri/remote-files'
import { resolveAttachments } from './attachments'
import { parseSlash } from './slash'
import { DeliveryError, stopDelivery, type Reason } from './delivery-error'
import { reasonCode } from './reason'

const typing = useTerminalTypingStore.getState
/** Bounds a wait by time. `within(ms)()` is true until it is over. */
export function within(ms: number) {
  const end = performance.now() + ms
  return () => performance.now() < end
}

/** `lanes.ts` takes the pane away after 30 seconds. Type nothing after the
 * first limit and press nothing after the second. The difference covers the
 * waits between them, the rest `accepted`. */
const TYPE_MS = 12_000
export const WRITE_MS = 20_000
const DRAWN_MS = 3000

/** Never judge a screen that still lacks output the PC already has. */
export async function requireDrawn(tid: string) {
  const drawn = await Promise.race([
    terminalDrawn(tid).then(() => true, () => false), sleep(DRAWN_MS).then(() => false),
  ])
  if (!drawn) stopDelivery('inactive')
}

// Navigation does not mark a draft. Reserve the pane across redraws so a
// concurrent Send or confirmation cannot use an interim selection.
const deliveries = new Map<string, { since: number }>()
/** `lanes.ts` has withdrawn the permission to write by then. A call to the
 * terminal that never returns must not lock the pane for good. */
const STUCK_MS = 35_000

export function isSending(tid: string) {
  const running = deliveries.get(tid)
  return !!running && performance.now() - running.since < STUCK_MS
}

/** Reserve the pane, or refuse. Returns what releases it again. */
export function claim(tid: string) {
  if (isSending(tid)) stopDelivery('busy')
  const mine = { since: performance.now() }
  deliveries.set(tid, mine)
  return () => {
    if (deliveries.get(tid) === mine) deliveries.delete(tid)
  }
}

/** Our last paste per pane until its Enter is confirmed. Local only: it lets
 * the phone finish or remove exactly this text after an interruption. */
export const unconfirmed = new Map<string, {
  spawn: string
  body: string
  revision: number | undefined
  stamp: number | undefined
  /** Enter was pressed without proof that the CLI took it. */
  entered?: true
}>()

export function rememberPaste(tid: string, spawn: string, body: string, entered?: true) {
  const { inputRev, lastKeyAt } = typing()
  unconfirmed.set(tid, { spawn, body, entered, revision: inputRev[tid], stamp: lastKeyAt[tid] })
}

// Readback accepts a visible suffix when the start has scrolled away.
// That evidence is valid only until the first local edit or dictation.
export function pendingPaste(tid: string) {
  const paste = unconfirmed.get(tid)
  const { inputRev, lastKeyAt } = typing()
  return paste && paste.spawn === getTerminalSpawnId(tid) &&
    paste.revision === inputRev[tid] && paste.stamp === lastKeyAt[tid] ? paste : undefined
}

/** The message field while it shows the text we left there. */
export function ownField(tid: string) {
  const paste = pendingPaste(tid)
  if (!paste) return
  const field = getRemoteInput(tid, paste.body)?.composer
  return field && holdsPaste(field, paste.body) ? field : undefined
}

/** The message field. Our own text is looked for first: a list of the CLI
 * and a numbered message look alike. */
export function liveField(tid: string) {
  return ownField(tid) ?? getRemoteInput(tid)?.composer
}

/** A key this fresh may not be drawn yet, so an empty field proves nothing. */
const TYPING_MS = 1000
const READ_MS = 80
/** Long pastes take the CLI a moment. */
const PASTE_MS = 4000
/** A hidden window draws output about a second late. */
const COVERED_MS = 2500
const REDRAW_MS = 2400
const SUBMIT_MS = 3000
type Step = { steps: number; pasted?: string }
/** One pane as the phone sees it. `guard` re-checks consent and identity. */
export type PaneTarget = { tid: string; spawn: string; generation: string; guard: () => void }
export interface Destination {
  tid: string
  spawn: string
  fileTarget: FileTarget
  uploadOwner?: string
  fileScope: string
  imageAccepted?: (handle: string, submitted: number) => void
  /** Did the phone see the ordinary chat, now or in a recent interval? A
   * message belongs to the conversation, not to one task of its agent. */
  sawChat: () => boolean
  /** Re-check consent, workspace, physical pane and conversation. */
  current: () => Pick<Pane, 'action' | 'question' | 'input' | 'slash'>
  consumeAnswer: (sinceMs: number) => void
}

function promptBody(text?: string, attached = false) {
  if (typeof text !== 'string' || text.length > MAX_PROMPT_LENGTH) stopDelivery('invalid')
  const body = sanitizePromptText(text).replace(/\r?\n/g, '\r')
  if ((!attached && !body.trim()) || body.trimStart().startsWith('/')) stopDelivery('invalid')
  return body
}

function slashBody(q: Request, field: ReturnType<typeof getRemoteInput>) {
  const command = parseSlash(q.agent ?? '', q.text)
  // An older phone can ask for consent where this desktop does not.
  if (!command || !q.text || (command.confirm && q.confirmed !== true) ||
      !field || field.steps) stopDelivery('slash')
  if (!field.composer) stopDelivery('held')
  if (!field.composer.empty) stopDelivery('draft')
  if (q.agent === 'codex' && field.input !== 'message') stopDelivery('codexPrompt')
  if (field.input !== 'message' || !canReadBack(field, q.text)) stopDelivery('slash')
  return q.text
}

/** Wait for the CLI to take an Enter. It empties the field, or opens
 * something else in its place. For a command that is the expected result.
 * After a message (`strict`) only the field itself can show what happened. */
export async function accepted(tid: string, holds: (live: RemoteInput) => boolean, strict = false) {
  let covered = false
  function taken() {
    const read = getRemoteInput(tid)
    if (!read) stopDelivery('submitted')
    const live = { ...read, composer: read.composer ?? liveField(tid) }
    // One frame without the field can be a redraw. Two are another screen.
    if (!holds(live) && (live.composer || (covered && !strict))) return true
    covered = !live.composer
    return false
  }
  const waiting = within(SUBMIT_MS)
  do {
    await sleep(READ_MS)
    if (taken()) return
  } while (waiting())
  // An old screen must not claim that the text is still there: the phone
  // would offer it again.
  await requireDrawn(tid).catch(() => stopDelivery('submitted'))
  if (taken()) return
  stopDelivery(covered ? 'hidden' : 'unsubmitted')
}

/** Is the field usable right now? Every write depends on the live screen,
 * never on the detector: an unknown menu looks idle to it. */
export function readField(tid: string, pasted?: string, list = false): Composer {
  const info = getTerminalDraftInfo(tid)
  const live = getRemoteInput(tid, pasted)
  if (getTerminalStatus(tid).kind !== 'running' || !info || !live) stopDelivery('inactive')
  if (info.composing) stopDelivery('composing')
  return live.composer ?? (pasted === undefined ? liveField(tid) : undefined) ??
    (list ? live.list : undefined) ?? stopDelivery('held')
}

/** When we marked our own last paste. It is not somebody typing. */
const pastedAt = new Map<string, number>()

/** Protect the pasted text before IPC, even if the phone leaves before Enter. */
export function markPaste(tid: string) {
  resetTerminalInputSegment(tid)
  const stamp = typing().markDraft(tid, Date.now())
  pastedAt.set(tid, stamp)
  return stamp
}

export function typedJustNow(tid: string) {
  return !!typing().dirty[tid] && typing().lastKeyAt[tid] !== pastedAt.get(tid) && Date.now() - (typing().lastKeyAt[tid] ?? 0) < TYPING_MS
}

export async function checkAlive(tid: string) {
  if (!(await isTerminalAgentAlive(tid).catch(() => false))) stopDelivery('inactive')
}

export const SENT = 'Sent to pane'

/** The text to paste, with the files it refers to. */
export async function messageBody(q: Request, d: Destination, ready: () => void) {
  const attached = q.attachments !== undefined
  let body = promptBody(q.text, attached)
  ready()
  if (attached) {
    const paths = await resolveAttachments(q, d.fileTarget, d.fileScope, ready, d.uploadOwner).catch(error => {
      if (error instanceof DeliveryError || reasonCode(error)) throw error
      return stopDelivery('files')
    })
    body = body.trim() ? body + ' ' + paths : paths
  }
  // A reference at the end opens a completion list, which would take Enter.
  return { body, suffix: /(?:^|\s)[@$](?:"[^"]*"?|\S*)$/.test(body) ? ' ' : '' }
}

/** Put a message into the agent's own field. Positive proof at each step:
 * the field is there and empty, it shows our text, and Enter emptied it. */
async function deliverMessage(q: Request, d: Destination): Promise<Response> {
  const { tid, spawn } = d
  const canType = within(TYPE_MS)
  const canSubmit = within(WRITE_MS)
  const rev = typing().inputRev[tid]
  let priorQueue = false
  let stamp: number | undefined
  let attempted: Reason | undefined
  function check(pasted?: string) {
    try {
      d.current()
    } catch {
      stopDelivery('gone')
    }
    if (typing().inputRev[tid] !== rev || (stamp !== undefined && typing().lastKeyAt[tid] !== stamp)) stopDelivery('input')
    if (!getTerminalDraftInfo(tid)?.bracketed) stopDelivery('pasteMode')
    return readField(tid, pasted)
  }
  function ready() {
    if (!d.sawChat()) stopDelivery('stale')
    const field = check()
    if (!field.empty) stopDelivery('draft')
    if (typedJustNow(tid)) stopDelivery('input')
    // Queue markers are observable only while the field is empty. A PC
    // image queued before our paste could become the next transcript row.
    if (d.imageAccepted && q.attachments && getRemoteInput(tid)?.queue) priorQueue = true
  }
  const { body, suffix } = await messageBody(q, d, ready)
  await checkAlive(tid)
  await requireDrawn(tid)
  ready()
  if (!canType()) stopDelivery('late')
  try {
    stamp = markPaste(tid)
    rememberPaste(tid, spawn, body)
    attempted = 'pasted'
    await writeTerminalChecked(tid, spawn, '\x1b[200~' + body + suffix + '\x1b[201~')
    await sleep(SUBMIT_DELAY_MS)
    const arriving = within(PASTE_MS)
    const covering = within(COVERED_MS)
    for (;;) {
      try {
        if (holdsPaste(check(body), body)) break
      } catch (error) {
        // The field can be missing for a moment while a long paste arrives.
        if (!(error instanceof DeliveryError) || error.reason !== 'held' || !covering()) throw error
      }
      if (!arriving()) stopDelivery('draft')
      await sleep(READ_MS)
    }
    await checkAlive(tid)
    await requireDrawn(tid)
    if (!holdsPaste(check(body), body)) stopDelivery('draft')
    if (!canSubmit()) stopDelivery('late')
    attempted = 'submitted'
    const image = d.imageAccepted && !priorQueue && !q.text?.trim() && q.attachments?.length === 1 &&
      /\.(?:png|jpe?g|webp)"$/i.test(body) ? q.attachments[0] : undefined
    const submitted = Date.now()
    await writeTerminalChecked(tid, spawn, '\r')
    // Text typed on the PC right after our Enter is not ours.
    await accepted(tid, ({ composer }) => !!composer && !composer.empty &&
      (typing().inputRev[tid] === rev || holdsPaste(composer, body)), true)
    unconfirmed.delete(tid)
    if (typing().inputRev[tid] === rev && typing().lastKeyAt[tid] === stamp) {
      typing().clearTyping(tid)
      if (image) d.imageAccepted?.(image, submitted)
    }
    return { id: q.id, note: SENT }
  } catch (error) {
    const reason = error instanceof DeliveryError ? error.reason : 'gone'
    if (reason === 'unsubmitted' || reason === 'hidden' || !attempted) throw error
    stopDelivery(attempted === 'pasted' && reason === 'held' ? 'covered' : attempted, reason)
  }
}

/** Everything the phone can enter. Refusals always carry a fixed reason. */
export async function deliverInput(q: Request, destination: Destination): Promise<Response> {
  const { tid } = destination
  const release = claim(tid)
  try {
    const live = q.op === 'prompt.send' ? getRemoteInput(tid) : undefined
    const blocked = useAgentStateStore.getState().byId[tid]?.state === 'blocked'
    // Without the field a blocked pane has a question. Answer or wait for it.
    if (q.op === 'prompt.send' && (live?.composer || !blocked)) return await deliverMessage(q, destination)
    return await deliverStrict(q, destination)
  } catch (error) {
    if (error instanceof DeliveryError || reasonCode(error)) throw error
    stopDelivery('gone')
  } finally {
    release()
  }
}

/** Commands, answers and interrupts: bound to the exact state the phone saw. */
async function deliverStrict(q: Request, { tid, spawn, current, consumeAnswer }: Destination): Promise<Response> {
  const { id, op, text } = q
  const slash = op === 'slash.send'
  const paste = slash || op === 'prompt.send'
  const interval = useAgentStateStore.getState().byId[tid] ?? stopDelivery('stale')
  const state = interval.state
  // Codex rejects Enter on /compact during a turn. Tab places that exact
  // command in the native follow-up queue. Never replay a previous attempt.
  const deferCompact = slash && state === 'working' && q.agent === 'codex' && text === '/compact'
  const rev = typing().inputRev[tid]
  const canType = within(TYPE_MS)
  const canSubmit = within(WRITE_MS)
  let action = q.action
  let step: Step | undefined
  let draftStamp: number | undefined
  let attempted: 'moved' | 'pasted' | 'submitted' | undefined

  function checkTarget() {
    const issued = current()
    const now = useAgentStateStore.getState().byId[tid]
    const info = getTerminalDraftInfo(tid)
    if (slash && ((state !== 'idle' && state !== 'working') || !q.slash || q.slash !== issued.slash)) stopDelivery('stale')
    if (now?.state !== state || now.sinceMs !== interval.sinceMs) stopDelivery('stale')
    if (getTerminalStatus(tid).kind !== 'running' || !info) stopDelivery('inactive')
    if (info.composing) stopDelivery('composing')
    if (typing().inputRev[tid] !== rev) stopDelivery('input')
    // The field or question was read as empty. A dirty flag can be old: keys
    // pressed in a menu set it too. Only a key still being drawn counts.
    if (draftStamp === undefined ? paste && typedJustNow(tid) : typing().lastKeyAt[tid] !== draftStamp) stopDelivery('input')
    return issued
  }
  function checkAction() {
    const issued = checkTarget()
    if (action !== issued.action || (state !== 'idle' && !action)) stopDelivery('stale')
    if (op === 'agent.answer' && (!text || text !== issued.question)) stopDelivery('stale')
    if (op === 'agent.interrupt' && state === 'blocked') {
      // Codex can keep its Action Required title for an asynchronous question
      // while tools run. Only interrupt through the observed empty chat field.
      if (getTerminalAgentId(tid) !== 'codex' || issued.input !== 'message' || issued.question) stopDelivery('stale')
      const screen = getRemoteScreen(tid)
      if (!screen || screen.held || screen.menu || screen.requestedAt !== undefined ||
          !getRemoteInput(tid)?.composer?.empty || typedJustNow(tid)) stopDelivery('held')
    }
    return issued
  }
  const initial = checkAction()
  const field = slash || (initial.input && initial.input !== 'wait') ? getRemoteInput(tid) : undefined

  function matches(expected: Step, now = getRemoteInput(tid, expected.pasted)) {
    return field && now && now.input === field.input && now.cols === field.cols &&
      now.steps === expected.steps && (now.context === field.context ||
        (slash && !!expected.pasted && !!now.modeCovered && field.context.startsWith('❯ ')))
  }

  // Our own Down or paste changes the public action. Pin a successor only
  // on the exact expected redraw. Poll only while the previous frame is
  // still intact, never retry a write or follow an unrelated screen.
  async function redraw(next: Step) {
    if (!field) return sleep(SUBMIT_DELAY_MS)
    const previous = step ?? { steps: field.steps }
    const waiting = within(REDRAW_MS)
    if (next.pasted) await sleep(SUBMIT_DELAY_MS - READ_MS)
    do {
      await sleep(READ_MS)
      const issued = checkTarget()
      if (matches(next)) {
        if (!slash) action = issued.action ?? stopDelivery('stale')
        step = next
        return
      }
      if (issued.action !== action || !matches(previous)) stopDelivery('stale')
    } while (waiting())
    stopDelivery('stale')
  }

  async function send(data?: string, pasted?: string, command?: string) {
    await checkAlive(tid)
    // The usual working interrupt needs no screen proof. With a pending
    // question, check the latest redraw for an intervening dialog first.
    if (op !== 'agent.interrupt' || state === 'blocked') await requireDrawn(tid)
    checkAction()
    if (!slash && step && !matches(step)) stopDelivery('stale')
    if (data === undefined) return // no key, reset, draft or consumption for a wait
    if (!((data === '\r' || data === '\t') ? canSubmit : canType)()) stopDelivery('late')
    if (paste) {
      if (!getTerminalDraftInfo(tid)?.bracketed) stopDelivery('pasteMode')
      // The detector is timer-driven. A newly drawn menu can still be
      // labelled idle, even between paste and Enter. Re-read the live
      // buffer after liveness, immediately before each write.
      if (slash) {
        const live = getRemoteInput(tid, pasted)
        if (!live) stopDelivery('inactive')
        if (!matches(step ?? { steps: 0 }, live) || live.input !== 'message') stopDelivery(live.composer ? 'draft' : 'held')
      }
      if (data.startsWith('\x1b[200~')) {
        draftStamp = markPaste(tid)
        if (command) rememberPaste(tid, spawn, command)
      }
    }
    attempted = data.startsWith('\x1b[200~') ? 'pasted' : paste && data !== '\r' && data !== '\t' ? 'moved' : 'submitted'
    if (op === 'agent.answer' || (data === '\r' && field?.input === 'answer'))
      consumeAnswer(interval.sinceMs)
    await writeTerminalChecked(tid, spawn, data)
  }

  try {
    if (op === 'agent.interrupt' && (state === 'working' || state === 'blocked')) {
      // Ctrl+C clears a draft first and would leave the agent running.
      const draft = getRemoteInput(tid)?.composer
      await send(draft && !draft.empty ? '\x1b' : '\x03')
    } else if (op === 'agent.answer' && state === 'blocked') await send('\r')
    else if (slash || (op === 'prompt.send' && state === 'blocked')) {
      if (q.attachments !== undefined) stopDelivery(slash ? 'slash' : 'held')
      const body = slash ? slashBody(q, field) : promptBody(text)
      if (!slash && (field?.input !== 'answer' || !canReadBack(field, body))) {
        await send()
        return { id, waitingForInput: true }
      }
      if (!getTerminalDraftInfo(tid)?.bracketed) stopDelivery('pasteMode')
      for (let steps = field?.steps ?? 0; steps > 0; steps--) {
        await send('\x1b[B')
        await redraw({ steps: steps - 1 })
      }
      // Move beyond bare tokens to dismiss completion, except Codex /goal
      // where a space opens the argument picker with "clear" highlighted.
      // Screen rows trim trailing spaces, so read back the canonical command.
      const bareGoal = q.agent === 'codex' && body === '/goal'
      const suffix = slash && !bareGoal && !deferCompact && !body.includes(' ') ? ' ' : ''
      await send('\x1b[200~' + body + suffix + '\x1b[201~', undefined, slash ? body : undefined)
      await redraw({ steps: 0, pasted: body })
      await send(deferCompact ? '\t' : '\r', body)
      const own = typing().inputRev[tid] === rev
      await accepted(tid, live => slash
        ? !!live.composer && !live.composer.empty && (own || holdsPaste(live.composer, body))
        : !!matches({ steps: 0, pasted: body }))
      unconfirmed.delete(tid)
      if (typing().inputRev[tid] === rev && typing().lastKeyAt[tid] === draftStamp)
        typing().clearTyping(tid)
    } else stopDelivery('stale')
    if (deferCompact) return { id, note: 'Sent Tab for /compact. Check Live output to verify the Codex queue.' }
    return { id, note: slash ? 'Sent to CLI. Check Live output for the result.' : SENT }
  } catch (error) {
    // A checked write can have reached its target even if IPC failed.
    // Never suggest a blind retry or let this become a phone-side wait.
    const reason = error instanceof DeliveryError ? error.reason : 'gone'
    if (attempted && reason !== 'unsubmitted' && reason !== 'hidden') stopDelivery(attempted, reason)
    throw error
  }
}
