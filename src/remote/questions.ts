import type { QuestionScreen, SubmittedQuestion } from '@/lib/question-screen'
import { sanitizePromptText } from '@/lib/prompt-sanitize'
import { answerTextIssue } from './answer-text'
import {
  getQuestionResult, getQuestionScreen, getRemoteQuestions, getTerminalAgentId,
  getTerminalDraftInfo, getTerminalSpawnId, getTerminalStatus,
} from '@/lib/terminal-registry'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import { writeTerminalChecked } from '@/tauri/terminal'
import { random } from './channel'
import { sleep } from './clock'
import {
  checkAlive, claim, isSending, markPaste, requireDrawn, typedJustNow, within,
  WRITE_MS, type PaneTarget,
} from './delivery'
import { DeliveryError, stopDelivery } from './delivery-error'
import type { Pane, QuestionAnswer, QuestionForm, Request, Response } from './protocol'

type Destination = PaneTarget & { current: () => Pick<Pane, 'action'>; consumeAnswer: () => void }
type Offer = { token: string; key: string }
const offers = new Map<string, Offer>()
// Only retain the consecutive steps this controller actually took. These
// values are for local receipt comparison and never go into the inventory.
const batches = new Map<string, { scope: string; picks: SubmittedQuestion[] }>()
// While Enter is being processed, a watch (possibly from a replacement
// controller) can still read the old page with a different cursor or checks.
// Retain the identity of one unresolved page. A review's text can contain
// all previous answers, so identify that page solely by its Claude hook.
const consumed = new Map<string, string>()
let watch = 0

export function clearQuestionForms() {
  offers.clear()
  batches.clear()
  watch++
}

export function forgetQuestion(tid: string) {
  offers.delete(tid)
  batches.delete(tid)
  consumed.delete(tid)
}

const typing = useTerminalTypingStore.getState

function identity(tid: string, generation: string) {
  return JSON.stringify([generation, getTerminalSpawnId(tid), getTerminalAgentId(tid), getRemoteQuestions(tid)])
}

function pageKey(origin: string, screen: QuestionScreen) {
  // A resize invalidates consent to submit, but cannot undo a write.
  const { mode, page, total, question, options } = screen.form
  const compact = (value: string) => value.replace(/\s+/g, '')
  return origin + (mode === 'review' ? 'review'
    : JSON.stringify([mode, page, total, compact(question), options.map(o => compact(o.label))]))
}

/** Legacy text delivery replaces the placeholder before Enter. Capture its
 * original page before navigation, but only spend it when Enter is attempted. */
export function legacyCommit(tid: string, generation: string) {
  const screen = getQuestionScreen(tid)
  const commits = screen && screen.form.mode !== 'opener' &&
    (screen.form.mode !== 'multiple' || screen.selected === screen.confirm)
  const page = commits ? pageKey(identity(tid, generation), screen) : undefined
  return () => {
    offers.delete(tid)
    if (page) consumed.set(tid, page)
  }
}

function interval(tid: string) {
  const state = useAgentStateStore.getState().byId[tid]
  return JSON.stringify([state?.state, state?.sinceMs])
}

function batchScope(tid: string, generation: string, page: QuestionScreen) {
  // The review values are evidence to compare, not part of the scope. A
  // redraw changing those values must not erase the expected answers.
  return JSON.stringify([pageKey(identity(tid, generation), page), interval(tid), typing().inputRev[tid], page.headers])
}

function priorPicks(tid: string, generation: string, screen?: QuestionScreen) {
  const batch = batches.get(tid)
  if (batch && screen && batch.scope === batchScope(tid, generation, screen)) return batch.picks
  batches.delete(tid)
  return []
}

function matchesReview(form: QuestionScreen['form'], picks: SubmittedQuestion[]) {
  if (form.mode !== 'review') return true
  // A phone can join partway through. Only the observed suffix is known.
  const rows = form.question.split('\n')
  return picks.every(({ labels }, i) => {
    const row = rows[rows.length - picks.length + i]
    return !!row && row.slice(row.indexOf(':') + 1).trim() === labels.join(', ')
  })
}

function key(tid: string, generation: string, action: string | undefined, screen: QuestionScreen) {
  return JSON.stringify([identity(tid, generation), interval(tid), action, typing().inputRev[tid],
    typing().lastKeyAt[tid], screen.cols, screen.context, screen.view])
}

// Codex 0.180 async_questions/input.rs and layout.rs allow up to eight
// inline rows, including Other. Retain the existing four-row safety budget
// for the other editors. Recompute from the live pane, never phone input.
function answerArea(screen: QuestionScreen) {
  return { columns: Math.max(0, screen.cols - 10), rows: screen.async ? 8 : 4 }
}

export function questionForm(tid: string, generation: string, action?: string): QuestionForm | undefined {
  // Reads can race a preflight. Hide its controls without revoking the
  // capability the reserved delivery is about to revalidate and consume.
  if (isSending(tid)) return
  const screen = getQuestionScreen(tid)
  const prior = priorPicks(tid, generation, screen)
  const info = getTerminalDraftInfo(tid)
  // A blocking Codex picker can paint one watch tick before the detector
  // assigns its action token. Avoid offering a choice that is already stale.
  if (screen?.unanswered !== undefined && useAgentStateStore.getState().byId[tid]?.state !== 'blocked') {
    offers.delete(tid)
    return
  }
  if (!screen || !matchesReview(screen.form, prior) || !info || info.composing ||
      typedJustNow(tid) || getTerminalStatus(tid).kind !== 'running' ||
      consumed.get(tid) === pageKey(identity(tid, generation), screen)) {
    offers.delete(tid)
    return
  }
  const current = key(tid, generation, action, screen)
  let entry = offers.get(tid)
  if (entry?.key !== current) offers.set(tid, entry = { token: random(), key: current })
  const editable = screen.form.mode === 'text' || screen.form.other || screen.form.notes
  return { ...screen.form, ...(editable ? { answerArea: answerArea(screen) } : {}), token: entry.token }
}

function answerFor(q: Request, screen: QuestionScreen): QuestionAnswer {
  const { form } = screen
  if (q.op === 'question.open') {
    if (form.mode !== 'opener' || q.answer !== undefined || q.confirmed !== undefined) stopDelivery('request')
    return { ids: [], text: undefined }
  }
  if (q.op !== 'question.submit' || q.confirmed !== true) stopDelivery('consent')
  const answer = q.answer
  if (!answer || !Array.isArray(answer.ids) || Object.keys(answer).some(k => k !== 'ids' && k !== 'text'))
    stopDelivery('request')
  const { ids, text } = answer
  if (ids.length > form.options.length || new Set(ids).size !== ids.length ||
      ids.some(id => !form.options.some(o => o.id === id))) stopDelivery('request')
  if (text !== undefined) {
    if (typeof text !== 'string' || sanitizePromptText(text) !== text) stopDelivery('answerInvalid')
    const issue = answerTextIssue(text, answerArea(screen))
    if (issue) stopDelivery(issue)
  }
  switch (form.mode) {
    case 'single':
      if (ids.length === 1 ? text === undefined || form.notes : !ids.length && form.other && text) break
      stopDelivery('request')
    case 'multiple':
      if (!ids.length || text !== undefined || !screen.toggle || screen.confirm === undefined) stopDelivery('request')
      break
    case 'text':
      if (!text || ids.length) stopDelivery('request')
      break
    case 'review':
      if (ids.length || text !== undefined) stopDelivery('request')
      break
    default:
      stopDelivery('request')
  }
  return { ids, text }
}

/** A different heading alone is never evidence of advancement. */
function advanced(agent: string, before: QuestionScreen, after: QuestionScreen) {
  const from = before.form, to = after.form
  if (from.mode === 'opener') return agent === 'codex' && (to.mode === 'single' || to.mode === 'text')
  if (from.mode === 'review' || to.mode === 'opener') return false
  if (before.async) return !!after.async && !!from.total && (to.total ?? 1) === from.total - 1
  if (!from.page || !from.total || from.total !== to.total || to.page !== from.page + 1) return false
  if (agent === 'claude-code') return !!after.priorAnswered && JSON.stringify(before.headers) === JSON.stringify(after.headers)
  return before.unanswered !== undefined && after.unanswered === before.unanswered - 1
}

export async function deliverQuestion(q: Request, target: Destination): Promise<Response> {
  const { tid, generation, spawn } = target
  const offer = offers.get(tid)
  if (!offer || offer.token !== q.formToken || generation !== q.generation ||
      (q.agent !== 'codex' && q.agent !== 'claude-code') || getTerminalAgentId(tid) !== q.agent) stopDelivery('view')
  const agent = q.agent
  const release = claim(tid)
  let attempted = false
  try {
    const owner = watch
    const origin = identity(tid, generation)
    const state = interval(tid)
    const rev = typing().inputRev[tid]
    const wasDirty = typing().dirty[tid]
    let stamp = typing().lastKeyAt[tid]
    let action = q.action
    const writable = within(WRITE_MS)
    let pasted: string | undefined

    function check(final = false) {
      target.guard()
      const current = target.current()
      if (owner !== watch || getTerminalSpawnId(tid) !== spawn || getTerminalStatus(tid).kind !== 'running' ||
          origin !== identity(tid, generation) || (!final && state !== interval(tid))) stopDelivery('stale')
      const info = getTerminalDraftInfo(tid)
      if (!info || info.composing || typing().inputRev[tid] !== rev ||
          typing().lastKeyAt[tid] !== stamp || typedJustNow(tid)) stopDelivery('input')
      return current.action
    }

    const initial = getQuestionScreen(tid) ?? stopDelivery('view')
    if (check() !== action || offer.key !== key(tid, generation, action, initial)) stopDelivery('view')
    const { ids, text } = answerFor(q, initial)
    if (text && !getTerminalDraftInfo(tid)?.bracketed) stopDelivery('pasteMode')
    const { form, context, cols } = initial
    const selected = form.options.filter(o => ids.includes(o.id))
    const labels = selected.map(o => o.label)
    if (text) labels.push(text)
    const prior = priorPicks(tid, generation, initial)
    if (!matchesReview(form, prior)) stopDelivery('view')
    const picks = form.mode === 'review' ? prior : [...prior, { question: form.question, labels }]
    const batch = !initial.async && picks.length === form.total ? picks : undefined
    let step = initial

    async function send(data: string, commit = false, paste = false) {
      await checkAlive(tid)
      await requireDrawn(tid)
      if (check() !== action || !writable()) stopDelivery('stale')
      const now = getQuestionScreen(tid, pasted)
      if (!now || now.view !== step.view || now.context !== context || now.cols !== cols) stopDelivery('view')
      if (paste && !getTerminalDraftInfo(tid)?.bracketed) stopDelivery('pasteMode')
      if (!attempted) {
        if (offers.get(tid) !== offer) stopDelivery('view')
        offers.delete(tid)
        batches.delete(tid)
        if (form.mode !== 'opener') consumed.set(tid, pageKey(origin, initial))
      }
      if (paste) stamp = markPaste(tid)
      if (commit) target.consumeAnswer()
      attempted = true
      await writeTerminalChecked(tid, spawn, data)
    }

    // Only the predicted key effect can grant permission for the next key.
    // Wait on a still-identical old screen, but never retry the write.
    async function change(data: string, cursor: number, toggle = false, body?: string, notes = !!step.notesActive) {
      await send(data, false, body !== undefined)
      const pending = within(2500)
      do {
        await sleep(70)
        const nextAction = check()
        const next = getQuestionScreen(tid, body)
        if (next && next.context === context && next.cols === cols && next.selected === cursor &&
            next.text === body && !!next.notesActive === notes &&
            next.form.options.length === step.form.options.length &&
            next.form.options.every((o, i) => !!o.checked === ((toggle && i === cursor) !== !!step.form.options[i].checked))) {
          action = nextAction
          step = next
          pasted = body
          return
        }
        if (nextAction !== action || getQuestionScreen(tid)?.view !== step.view) stopDelivery('view')
      } while (pending())
      stopDelivery('late')
    }

    async function move(to: number) {
      if (to < 0 || to > form.options.length + 1) stopDelivery('view')
      while (step.selected !== to) {
        const down = step.selected < to
        await change(down ? '\x1b[B' : '\x1b[A', step.selected + (down ? 1 : -1))
      }
    }

    if (form.mode === 'opener') {
      await send('\x1b[1;2D')
    } else {
      if (form.mode === 'multiple') {
        for (const [i, option] of form.options.entries()) {
          if (!!option.checked === ids.includes(option.id)) continue
          await move(i)
          await change(initial.toggle === 'space' ? ' ' : '\r', i, true)
        }
        if (initial.confirm !== -1) await move(initial.confirm!)
        if (step.form.options.some(o => !!o.checked !== ids.includes(o.id))) stopDelivery('view')
      } else if (form.mode === 'single') {
        const index = ids.length ? form.options.indexOf(selected[0]) : form.options.length
        if (step.notesActive && step.selected !== index) await change('\t', step.selected, false, undefined, false)
        await move(index)
        if (text && ids.length && !step.notesActive) await change('\t', step.selected, false, undefined, true)
      }
      if (text) await change('\x1b[200~' + text + '\x1b[201~', step.selected, false, text)
      // Enter on a Claude checkbox toggles it. Its tab-switch shortcut
      // advances to the next question (or to the final Submit review).
      await send(form.mode === 'multiple' && initial.confirm === -1 ? '\x1b[C' : '\r', true)
    }

    const waiting = within(3000)
    do {
      await sleep(80)
      check(true)
      const now = getQuestionScreen(tid)
      const next = now && advanced(agent, initial, now)
      const submitted = !now && form.mode !== 'opener' && getQuestionResult(tid, initial, labels, batch)
      if (next || submitted) {
        if (submitted) consumed.delete(tid)
        if (pasted && !wasDirty) typing().clearTyping(tid)
        if (next && now && !initial.async && form.mode !== 'opener') {
          batches.set(tid, { scope: batchScope(tid, generation, now), picks })
          if (!matchesReview(now.form, picks)) stopDelivery('questionUnverified')
        }
        return { id: q.id, delivery: 'sent',
          note: submitted ? 'Submitted' : form.mode === 'opener' ? 'Opened' : 'Next question' }
      }
      if (now && now.view !== step.view) stopDelivery('view')
    } while (waiting())
    stopDelivery('questionUnverified')
  } catch (e) {
    if (attempted) stopDelivery('questionUnverified', e instanceof DeliveryError ? e.reason : undefined)
    if (e instanceof DeliveryError) throw e
    stopDelivery('gone')
  } finally {
    release()
  }
}
