import {
  getRemoteInput,
  getTerminalDraftInfo,
  getTerminalStatus,
  paneHasPromptDraft,
  resetTerminalInputSegment,
  terminalDrawn,
} from '@/lib/terminal-registry'
import { canReadBack } from '@/lib/remote-input'
import { sanitizePromptText } from '@/lib/prompt-sanitize'
import { SUBMIT_DELAY_MS } from '@/lib/war-room-delivery'
import { sleep as delay } from './clock'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import { isTerminalAgentAlive, writeTerminalChecked } from '@/tauri/terminal'
import { fail, MAX_PROMPT_LENGTH, type Pane, type Request, type Response } from './protocol'
import type { FileTarget } from '@/tauri/remote-files'
import { resolveAttachments } from './attachments'
import { parseSlash } from './slash'
import { stopDelivery } from './delivery-error'

const typing = useTerminalTypingStore.getState
// A hidden window draws terminal output only about once a second.
const REDRAW_READS = 30
const DRAWN_MS = 3000

/** Never judge a screen that still lacks output the PC already has. */
export async function requireDrawn(tid: string) {
  const drawn = await Promise.race([
    terminalDrawn(tid).then(() => true, () => false), delay(DRAWN_MS).then(() => false),
  ])
  if (!drawn) stopDelivery('inactive')
}

// Navigation does not mark a draft. Reserve the pane across redraws so a
// concurrent Send or confirmation cannot use an interim selection.
export const sending = new Set<string>()
type Step = { steps: number; pasted?: string }
interface Destination {
  tid: string
  spawn: string
  fileTarget: FileTarget
  fileScope: string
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
      field?.input !== 'message' || field.steps || !canReadBack(field, q.text)) stopDelivery('slash')
  return q.text
}

export async function deliverInput(q: Request, { tid, spawn, fileTarget, fileScope, current, consumeAnswer }: Destination): Promise<Response> {
  const { id, op, text } = q
  const slash = op === 'slash.send'
  const paste = slash || op === 'prompt.send'
  const interval = useAgentStateStore.getState().byId[tid] ?? fail()
  const state = interval.state
  const rev = typing().inputRev[tid]
  let action = q.action
  let step: Step | undefined
  let draftStamp: number | undefined
  let attempted: 'moved' | 'pasted' | 'submitted' | undefined

  function checkTarget() {
    const issued = current()
    const now = useAgentStateStore.getState().byId[tid]
    const info = getTerminalDraftInfo(tid)
    if (slash && (state !== 'idle' || !q.slash || q.slash !== issued.slash)) stopDelivery('stale')
    if (now?.state !== state || now.sinceMs !== interval.sinceMs) stopDelivery('stale')
    if (getTerminalStatus(tid).kind !== 'running' || !info) stopDelivery('inactive')
    if (info.composing) stopDelivery('composing')
    if (typing().inputRev[tid] !== rev) stopDelivery('input')
    if (draftStamp === undefined) {
      if (typing().dirty[tid] || (paste && paneHasPromptDraft(tid))) stopDelivery('draft')
    } else if (typing().lastKeyAt[tid] !== draftStamp) stopDelivery('input')
    return issued
  }
  function checkAction() {
    const issued = checkTarget()
    if (action !== issued.action || (state !== 'idle' && !action)) stopDelivery('stale')
    if (op === 'agent.answer' && (!text || text !== issued.question)) fail()
    return issued
  }
  if (sending.has(tid)) stopDelivery('busy')
  const initial = checkAction()
  const field = slash || (initial.input && initial.input !== 'wait') ? getRemoteInput(tid) : undefined

  function matches(expected: Step, now = getRemoteInput(tid, expected.pasted)) {
    return field && now && now.input === field.input && now.cols === field.cols &&
      now.context === field.context && now.steps === expected.steps
  }

  // Our own Down or paste changes the public action. Pin a successor only
  // on the exact expected redraw. Poll only while the previous frame is
  // still intact, never retry a write or follow an unrelated screen.
  async function redraw(next: Step) {
    if (!field) return delay(SUBMIT_DELAY_MS)
    const previous = step ?? { steps: field.steps }
    for (let attempt = 0; attempt < REDRAW_READS; attempt++) {
      await delay(!attempt && next.pasted ? SUBMIT_DELAY_MS : 80)
      const issued = checkTarget()
      if (matches(next)) {
        if (!slash) action = issued.action ?? fail()
        step = next
        return
      }
      if (issued.action !== action || !matches(previous)) fail()
    }
    fail()
  }

  async function send(data?: string, pasted?: string) {
    if (!(await isTerminalAgentAlive(tid).catch(() => false))) stopDelivery('inactive')
    // An interrupt confirms nothing and must not wait.
    if (op !== 'agent.interrupt') await requireDrawn(tid)
    checkAction()
    if (!slash && step && !matches(step)) fail()
    if (data === undefined) return // no key, reset, draft or consumption for a wait
    if (paste) {
      if (!getTerminalDraftInfo(tid)?.bracketed) stopDelivery('pasteMode')
      // The detector is timer-driven. A newly drawn menu can still be
      // labelled idle/working, even between paste and Enter. Re-read the
      // live buffer after liveness, immediately before *each* ordinary write.
      if (state !== 'blocked') {
        const live = getRemoteInput(tid, pasted)
        if (!live) stopDelivery('inactive')
        if (slash && (!matches(step ?? { steps: 0 }, live) || live.input !== 'message')) stopDelivery('slash')
        if (live.menu || live.input === 'answer') stopDelivery('stale')
      }
      if (data.startsWith('\x1b[200~')) {
        // Protect the pasted text before IPC, even if the phone leaves before Enter.
        resetTerminalInputSegment(tid)
        draftStamp = typing().markDraft(tid, Date.now())
        attempted = 'pasted'
      } else {
        attempted = data === '\r' ? 'submitted' : 'moved'
      }
    }
    if (op === 'agent.answer' || (data === '\r' && field?.input === 'answer'))
      consumeAnswer(interval.sinceMs)
    await writeTerminalChecked(tid, spawn, data)
  }

  sending.add(tid)
  try {
    if (op === 'agent.interrupt' && state === 'working') await send('\x03')
    else if (op === 'agent.answer' && state === 'blocked') await send('\r')
    else if (paste && (state === 'idle' || state === 'working' || state === 'blocked')) {
      const attached = q.attachments !== undefined
      if (attached && (slash || state === 'blocked')) stopDelivery('stale')
      let body = slash ? slashBody(q, field) : promptBody(text, attached)
      if (attached) {
        const paths = await resolveAttachments(q, fileTarget, fileScope, checkAction)
        body = body.trim() ? body + ' ' + paths : paths
      }
      if (state === 'blocked' && (!field || !canReadBack(field, body))) {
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
      const suffix = slash && !bareGoal && !body.includes(' ') ? ' ' : ''
      await send('\x1b[200~' + body + suffix + '\x1b[201~')
      await redraw({ steps: 0, pasted: body })
      await send('\r', body)
      if (typing().inputRev[tid] === rev && typing().lastKeyAt[tid] === draftStamp)
        typing().clearTyping(tid)
    } else fail()
    return { id, note: slash ? 'Sent to CLI. Check Live output for the result.' : 'Sent to pane' }
  } catch (error) {
    // A checked write can have reached its target even if IPC failed.
    // Never suggest a blind retry or let this become a phone-side wait.
    if (attempted) stopDelivery(attempted)
    throw error
  } finally {
    sending.delete(tid)
  }
}
