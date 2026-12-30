import type { QuestionForm } from '@/remote/protocol'
import { remoteInput, type RemoteScreen } from './remote-input'
import { matchesPastedRows } from './prompt-draft'

type Form = Omit<QuestionForm, 'token'>
type Option = Form['options'][number]

/** Only form leaves the desktop. Navigation reads the live cursor after each key. */
export interface QuestionScreen {
  form: Form
  cols: number
  context: string
  view: string
  selected: number
  priorAnswered?: boolean
  headers?: string[]
  unanswered?: number
  text?: string
  notesActive?: boolean
  async?: boolean
  toggle?: 'space' | 'enter'
  /** -1 uses the next-tab shortcut. Otherwise this is the Submit row. */
  confirm?: number
  previousResults?: string[]
}

type Step = Omit<QuestionScreen, 'view' | 'context' | 'cols'> & { anchor: string }
const rule = /^─{3,}$/
const unsafe = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]|…|\.{3}$|(?:allowcommand\?|trustthecontents|doyouwanttoproceed|waitingforpermission|allowthisconnection|ctrl\+etoexplain|tabtoamend|runadynamicworkflow\?|submitwithunansweredquestions\?)/iu
const plain = (s: string) => s.trim()
const compact = (s: string) => s.toLowerCase().replace(/\s/g, '')
const lastIndex = (rows: string[], pattern: RegExp) => rows.map(row => pattern.test(row.trim())).lastIndexOf(true)

export function questionScreen(agent: string, screen: RemoteScreen, pasted?: string): QuestionScreen | undefined {
  const { rows, cols } = screen
  if (cols < 20 || rows.length > 500 || rows.join('').length > 64000) return
  if (pasted !== undefined && /^(?:Type your answer(?: \(optional\))?|Other(?: \(write an answer\))?|Type something(?: else)?\.?|Add notes)$/i.test(pasted)) return
  const lines = rows.map(r => r.trimEnd())
  while (lines.length && !lines.at(-1)) lines.pop()
  const step = agent === 'claude-code' ? claude(lines, screen, pasted)
    : agent === 'codex' ? codex(lines, screen, pasted) : undefined
  if (!step || (pasted !== undefined && step.text !== pasted)) return
  const { anchor, ...state } = step
  const { form } = state
  const options = form.options.map(o => [o.label, o.description])
  if (options.length > 9 || new Set(options.map(([label]) => label)).size !== options.length) return
  const context = JSON.stringify([agent, cols, anchor, { ...form, options }])
  const content = [form.question.replaceAll('\n', ' '), ...options.flat(), anchor].join('')
  if (!form.question || context.length > 16000 || unsafe.test(content) || unsafe.test(compact(content))) return
  const view = JSON.stringify([context, state])
  // Keep the earlier receipt lines local to the operation. A repeated header
  // alone (especially Claude's generic heading) does not identify a receipt.
  return { ...state, cols, context, view, previousResults: lines.map(plain).filter(Boolean) }
}

const header = /^Question (\d+)\/(\d+) \((\d+) unanswered\)$/
const asyncProgress = /^(?:Questions · )?(\d+) of (\d+)$/
const shortcut = /^(?:⇧|shift\+)← to answer$/i
const optionRow = /^\s*(›?)\s*(\d+)\.\s+(.+)$/

function codex(rows: string[], screen: RemoteScreen, pasted?: string): Step | undefined {
  const opener = lastIndex(rows, shortcut)
  if (opener > 0 && remoteInput('codex', screen).composer?.empty) {
    const count = rows[opener - 1].trim().match(/^(?:\? )?([1-9]\d?) questions?$/)
    const below = rows.slice(opener + 1)
    if (!count || !below.some(row => /^\s*›/.test(row)) ||
        below.some(r => /[?] \d+ questions?|^\s*↳|allow command\?|enter to |^(?:\s*)Question \d+\//i.test(r))) return
    return { selected: -1, anchor: rows.slice(opener - 1, opener + 1).join(' '),
      form: { mode: 'opener', question: count[1] === '1' ? '1 question' : count[1] + ' questions', options: [] } }
  }
  const action = lastIndex(rows, /^enter (?:send|submit|next)\s+(?:⌃|ctrl\+)\] skip/i)
  if (action > 0) return asynchronous(rows, action, screen, pasted)
  const start = lastIndex(rows, header)
  if (start < 0) return
  const [, p, n, left] = rows[start].trim().match(header)!
  const page = Number(p), total = Number(n), unanswered = Number(left)
  if (page < 1 || total > 99 || page > total || unanswered !== total - page + 1) return
  const all = total > 1 && page === total
  const submit = all ? 'entertosubmitall' : 'entertosubmitanswer'
  const first = rows.findIndex((r,i) => i > start && /^(?:›|[0-9]+\.)/.test(r.trim()))
  if (first < start + 2) return
  const question = rows.slice(start + 1, first).map(plain).filter(Boolean).join(' ')
  const footer = lastIndex(rows, /^(?:tab (?:to add|or esc to clear) notes|enter to submit)/i)
  if (footer <= first) return
  const body = rows.slice(first,footer).filter(Boolean)
  const options: Option[] = []
  const tips = compact(rows.slice(footer).join('|')).replace(/\|+/g, '|')
  const anchor = rows[start]
  if (!optionRow.test(body[0] ?? '')) {
    if (tips !== submit + (total > 1 ? '|⌃p/⌃nchangequestion' : '') + '|esctointerrupt') return
    if (!verifiedField(body, first, screen, 'Type your answer (optional)', pasted)) return
    return { anchor, selected: -1, unanswered, text: pasted, form: { mode: 'text', page, total, question, options, all } }
  }
  const notesActive = tips === 'taboresctoclearnotes|' + submit
  if (!notesActive && tips !== 'tabtoaddnotes|' + submit + (total > 1 ? '|←/→tonavigatequestions' : '') + '|esctointerrupt') return
  let selected = -1
  for (const [i,r] of body.entries()) {
    const row = optionRow.exec(r)
    if (row) {
      if (row[2] !== String(options.length + 1)) return
      if (row[1]) {
        if (selected !== -1) return
        selected = options.length
      }
      const [label, ...more] = row[3].split(/ {2,}/)
      options.push({ id: row[2], label, description: more.join(' ') || undefined })
    } else if (notesActive && r.trim().startsWith('› ')) {
      if (!verifiedField(body.slice(i), rows.lastIndexOf(r,footer), screen, 'Add notes', pasted)) return
      return { anchor, selected, notesActive, unanswered, text: pasted,
        form: { mode: 'single', question, options, notes: true, page, total, all } }
    } else if (options.length && /^ {7,}\S/.test(r)) {
      const o = options[options.length - 1]
      if (o.description) o.description += ' ' + r.trim()
      else o.label += ' ' + r.trim()
    } else return
  }
  if (selected < 0 || notesActive) return
  return { anchor, selected, unanswered, form: { mode: 'single', question, options, notes: true, page, total, all } }
}

function verifiedField(lines: string[], start: number, screen: RemoteScreen, placeholder: string, pasted?: string) {
  if (!lines[0]?.trim().startsWith('› ') || screen.cursor !== start + lines.length - 1) return false
  if (pasted === undefined)
    return lines.length === 1 && lines[0].trim() === '› ' + placeholder && screen.plain(start).trim() === '›'
  return lines.every((r,i) => screen.plain(start+i).trimEnd() === r) &&
    matchesPastedRows(lines.map((r,i) => i ? r.trimStart() : r.trimStart().slice(2)), pasted)
}

// The side picker is a queue. Sending removes one item, so its total can shrink.
function asynchronous(rows: string[], action: number, screen: RemoteScreen, pasted?: string): Step | undefined {
  const footer = compact(rows.slice(action).join('')).replaceAll('shift+', '⇧').replaceAll('ctrl+', '⌃')
  const progress = lastIndex(rows, asyncProgress)
  const match = rows[progress]?.trim().match(asyncProgress)
  const page = match ? Number(match[1]) : 1, total = match ? Number(match[2]) : 1
  if (page < 1 || page > total || total > 99) return
  const next = page < total
  const tips = '⌃]skip⇧→' + (page > 1 ? 'prevquestion' : 'mainprompt') + (next ? '⇧←nextquestion' : '')
  if (![tips, ...(!next ? [tips + '⇧←queuedmessages'] : [])].some(t =>
    footer === 'entersubmit' + t || footer === 'enter' + (next ? 'next' : 'send') + t)) return
  let end = action
  while (end && !rows[end-1]) end--
  let first = end
  while (first && rows[first-1]) first--
  if (!first || first === end) return
  let last = first
  while (last && !rows[last-1]) last--
  let start = last
  while (start && rows[start-1] && start > progress + 1) start--
  if (start >= last || (progress >= 0 && rows.slice(progress + 1, start).some(Boolean))) return
  const question = rows.slice(start,last).map(plain).join(' ')
  const anchor = footer
  const body = rows.slice(first,end)
  const options: Option[] = []
  if (!optionRow.test(body[0])) {
    if (pasted === undefined ? body.length !== 1 || body[0].trim() !== 'Type your answer' :
      !matchesPastedRows(body.map(plain), pasted)) return
    if (screen.cursor < first || screen.cursor >= end) return
    return { async: true, selected: -1, anchor, text: pasted, form: { mode: 'text', question, page, total, options } }
  }
  let selected = -1
  for (const r of body) {
    const row = optionRow.exec(r)
    if (row) {
      if (row[2] !== String(options.length + 1)) return
      if (row[1]) {
        if (selected !== -1) return
        selected = options.length
      }
      options.push({ id: row[2], label: row[3] })
    } else if (/^ {7,}\S/.test(r) && options.length)
      options[options.length-1].label += ' ' + r.trim()
    else return
  }
  const other = options.pop()
  if (!other || !options.length || selected < 0 || (pasted !== undefined ?
    selected !== options.length || other.label !== pasted : !/^Other(?: \(write an answer\))?$/.test(other.label))) return
  return { async: true, selected, anchor, text: pasted, form: { mode: 'single', question, page, total, options, other: true } }
}

// Claude Code 2.1.358. The active tab is the inverse run, not the
// number of checked headers (the user can move between answered tabs).
function claude(rows: string[], screen: RemoteScreen, pasted?: string): Step | undefined {
  const shape = screen.choice
  if (!shape?.length || shape.length > 8) return
  const total = shape.length
  const top = lastIndex(rows, /^Ask(?: · |  )|^☐ /)
  if (top < 1 || !rule.test(rows[top-1].trim())) return
  const bar = rows[top].trim()
  const legacy = bar.startsWith('☐ ')
  const tabs = total > 1 ? bar.split(/ {2,}/).slice(1) : []
  const active = screen.activeTab?.(top)?.trim()
  const page = total === 1 ? 1 : tabs.findIndex(t => active === t) + 1
  const names = tabs.map(t => t.replace(/ ✔$/, ''))
  if (total === 1 ? !legacy && !/^Ask · \S/.test(bar) :
    !bar.startsWith('Ask  ') || names.length !== total + 1 || !page || names.at(-1) !== 'Submit' ||
    new Set(names).size !== names.length || tabs.slice(0,page-1).some(t => !t.endsWith(' ✔')) ||
    tabs.slice(page).some(t => t.endsWith(' ✔'))) return
  const priorAnswered = page > 1
  const headers = total > 1 ? names.slice(0, -1) : undefined
  const anchor = JSON.stringify([shape, total === 1 ? bar : names])
  const body = rows.slice(top+1).filter(Boolean)
  const foot = body.findIndex(r => /^(?:↑\/↓ to navigate|enter to select · )/i.test(r.trim()))
  if (foot < 2) return
  const footer = compact(body.splice(foot).join(''))
  const prefix = '↑/↓tonavigate·' + (total > 1 ? '←/→toswitch·' : '')
  const select = prefix + 'entertoselect·esctocancel'
  if (page > total) {
    if (footer !== select || body.length !== total + 2 || body.pop()?.trim() !== '2. Cancel' ||
        body.pop()?.trim() !== '❯ 1. Submit answers') return
    const values = body.map((r,i) => r.trim().startsWith(names[i] + ': ') ? r.trim().slice(names[i].length+1).trim() : '')
    if (values.some(v => !v || /^(?:unanswered|skipped)$/i.test(v))) return
    return { selected: 0, priorAnswered, anchor, headers,
      form: { mode: 'review', question: body.map(plain).join('\n'), options: [], page, total, all: true } }
  }
  const { options: count, multiSelect: multi } = shape[page-1]
  if (!Number.isInteger(count) || count < 1 || count > 9 || (legacy && multi)) return
  const first = body.findIndex(r => /^(?:❯ )?1\. /.test(r.trim()))
  if (first < 1 || body.slice(0, first).some(r => /[❯☐]|^\s*\d+\./.test(r))) return
  const question = body.splice(0,first).map(plain).join(' ')
  const options: Option[] = []
  let selected = -1
  const pick = (r: string, i: number, checkbox: boolean): Option | undefined => {
    const row = /^(❯ )?(\d+)\. (?:\[([ ✔])\] )?(.+)$/.exec(r.trim())
    if (!row || row[2] !== String(i+1) || checkbox !== (row[3] !== undefined)) return
    if (row[1]) {
      if (selected >= 0) return
      selected = i
    }
    return { id: row[2], label: row[4], checked: checkbox ? row[3] === '✔' : undefined }
  }
  for (let i=0; i<count; i++) {
    const option = pick(body.shift() ?? '', i, multi)
    if (!option || /^(?:Type something|Chat about this)/i.test(option.label)) return
    const desc: string[] = []
    while (body.length && /^ {5,}\S/.test(body[0])) desc.push(body.shift()!.trim())
    if (desc.length) option.description = desc.join(' ')
    options.push(option)
  }
  const other = pick(body.shift() ?? '', count, multi)
  if (!other || other.checked || selected < 0 && !multi) return
  if (pasted === undefined ? !/^Type something(?: else)?\.?$/i.test(other.label) :
      multi || selected !== count || other.label !== pasted) return
  if (multi) {
    const end = body.shift()?.trim()
    const label = total > 1 ? 'Next' : 'Submit'
    if (end === '❯    ' + label && selected < 0) selected = count+1
    else if (end !== label || selected < 0) return
    if (selected < count && footer !== prefix + 'spacetotoggle·esctocancel') return
  } else if (legacy) {
    if (!/^entertoselect·(?:(?:tab\/)?arrowkeys|arrows|↑\/?↓)tonavigate·esctocancel$/.test(footer)) return
    if (body[0] && rule.test(body[0].trim())) body.shift()
    if (body[0]?.trim() === (count+2) + '. Chat about this') body.shift()
  } else if (selected < count && footer !== select) return
  if (!legacy && selected >= count && footer !== prefix + 'entertoconfirm·esctocancel' &&
      !(selected === count && footer === prefix + 'entertoconfirm·ctrl+gtoeditinnotepad·esctocancel')) return
  if (body.length) return
  return { selected, anchor, priorAnswered, headers, text: pasted, toggle: multi ? 'space' : undefined,
    confirm: multi ? (total > 1 ? -1 : count+1) : undefined,
    form: { mode: multi ? 'multiple' : 'single', question, options, other: !multi, page, total } }
}

export type SubmittedQuestion = { question: string; labels: string[] }

export function questionResult(
  rows: string[], screen: QuestionScreen, labels: string[], batch?: SubmittedQuestion[],
): boolean {
  const { form, previousResults = [] } = screen
  const lines = rows.map(plain).filter(Boolean)
  const answers = form.all ? batch : [{ question: form.question, labels }]
  if (!answers?.length || (form.all && answers.length !== form.total)) return false
  let receipt: string[]
  if (screen.async) receipt = ['? ' + form.question, '• ' + labels[0]]
  else if (screen.unanswered !== undefined) {
    receipt = ['• Questions ' + form.total + '/' + form.total + ' answered']
    for (const answer of answers) {
      receipt.push('• ' + answer.question, 'answer: ' + answer.labels[0])
      if (answer.labels.length === 2) receipt.push('note: ' + answer.labels[1])
    }
  } else {
    receipt = ["● Answered Claude's questions:"]
    for (const answer of answers) receipt.push('· ' + answer.question + ' → ' + answer.labels.join(', '))
  }
  const occurrences = (source: string[]) => source.reduce((n, row, start) => {
    if (row.replace('Claude’s', "Claude's") !== receipt[0]) return n
    for (let i=1; i<receipt.length; i++) {
      if (source[start+i]?.replace(/^⎿\s*/, '') !== receipt[i]) return n
    }
    return n + 1
  }, 0)
  return occurrences(lines) > occurrences(previousResults)
}
