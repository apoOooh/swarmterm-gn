import type { RemoteScreen } from './remote-input'
import type { QuestionStep } from './question-screen'
import { matchesPastedRows } from './prompt-draft'

type Option = QuestionStep['form']['options'][number]

const asyncProgress = /^(?:Questions · )?(\d+) of (\d+)$/
export const optionRow = /^\s*(›?)\s*(\d+)\.\s+(.+)$/
export const sideFooter = /^enter (?:send|submit|next)\s+(?:⌃|ctrl\+)\] skip/i

// The side picker is a queue. Sending removes one item, so its total can shrink.
export function codexSidePanel(rows: string[], action: number, screen: RemoteScreen, pasted?: string):
    { start: number; step: QuestionStep } | undefined {
  const footer = rows.slice(action).join('').toLowerCase().replace(/\s/g, '').replaceAll('shift+', '⇧').replaceAll('ctrl+', '⌃')
  const progress = rows.map(r => asyncProgress.test(r.trim())).lastIndexOf(true)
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
  const question = rows.slice(start,last).map(r => r.trim()).join(' ')
  const panelStart = progress >= 0 ? progress : start
  const body = rows.slice(first,end)
  const options: Option[] = []
  if (!optionRow.test(body[0])) {
    if (pasted === undefined ? body.length !== 1 || body[0].trim() !== 'Type your answer' :
      !matchesPastedRows(body.map(r => r.trim()), pasted)) return
    if (screen.cursor < first || screen.cursor >= end) return
    return { start: panelStart, step: { async: true, selected: -1, anchor: footer, text: pasted,
      form: { mode: 'text', question, page, total, options } } }
  }
  let selected = -1
  let selectedRow = -1
  for (const [index, r] of body.entries()) {
    // Once Other is filled, numbered continuations are part of the answer.
    // Check every continuation against the original paste below.
    if (pasted !== undefined && selectedRow >= 0 && /^ {7,}\S/.test(r)) continue
    const row = optionRow.exec(r)
    if (row) {
      if (row[2] !== String(options.length + 1)) return
      if (row[1]) {
        if (selected !== -1) return
        selected = options.length
        selectedRow = index
      }
      options.push({ id: row[2], label: row[3] })
    } else if (/^ {7,}\S/.test(r) && options.length)
      options[options.length-1].label += ' ' + r.trim()
    else return
  }
  const other = options.pop()
  if (!other || !options.length || selected < 0 || (pasted !== undefined ?
    selected !== options.length || !matchesPastedRows([
      optionRow.exec(body[selectedRow])![3], ...body.slice(selectedRow + 1).map(r => r.trim()),
    ], pasted) : !/^Other(?: \(write an answer\))?$/.test(other.label))) return
  return { start: panelStart, step: { async: true, selected, anchor: footer, text: pasted,
    form: { mode: 'single', question, page, total, options, other: true } } }
}


// Codex can keep working while this dialog owns input. Pin the complete
// panel, including wraps, cursor marker, progress and shortcuts, never the
// moving transcript above it. Unknown or partial layouts retain every row.
export function questionView(agent: string, screen: RemoteScreen): string {
  const { rows, cols } = screen
  if (agent === 'codex' && cols >= 20 && rows.length <= 500 && rows.join('').length <= 64000) {
    const lines = rows.map(r => r.trimEnd())
    while (lines.length && !lines.at(-1)) lines.pop()
    const action = lines.map(r => sideFooter.test(r.trim())).lastIndexOf(true)
    const panel = action > 0 && codexSidePanel(lines, action, screen)
    if (panel) return JSON.stringify(['codex-side', cols, lines.slice(panel.start)])
  }
  return JSON.stringify(rows)
}
