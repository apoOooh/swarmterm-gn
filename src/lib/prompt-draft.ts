/**
 * "Does the agent's input box hold unsent text?" — read from the screen, not
 * from the typing store. The typing store only knows keystrokes this renderer
 * saw; a draft that survived a terminal-host reattach (or was typed before a
 * Swarmterm restart) is invisible to it, and typing a War Room nudge into
 * such a pane appends to the draft and the Enter sends the user's text.
 *
 * Pure: the caller hands in the bottom screen lines with DIM cells already
 * blanked (Claude Code renders its empty-box placeholder suggestion dim, so
 * without that an empty box would read as a draft). Only Claude Code's box
 * is recognised — two horizontal rules with a `>`/`❯` prompt line between —
 * any other layout answers false and the typing store stays the only guard.
 */
import type { IBufferCell, IBufferLine } from '@xterm/xterm'
import { isHorizontalRule, MORE_ABOVE, MORE_BELOW, promptBoxBody } from '@/lib/agent-state/regions'

const PROMPT_MARKERS = new Set(['>', '❯'])

export function promptBoxHasDraft(screen: string): boolean {
  // Rows of a scrolled draft are out of view, with them the prompt marker.
  const top = screen.split('\n').filter(isHorizontalRule).at(-2)
  if (top !== undefined && MORE_ABOVE.test(top.trim())) return true
  const body = promptBoxBody(screen)
  if (body === '') return false
  const lines = body.split('\n').map((l) => l.replace(/^\s*│/, '').replace(/│\s*$/, '').trim())
  const first = lines.findIndex((l) => l !== '')
  if (first === -1) return false
  const marker = lines[first][0]
  // No prompt marker: not the input box we know (a menu or dialog between
  // two rules) — no opinion.
  if (!PROMPT_MARKERS.has(marker)) return false
  lines[first] = lines[first].slice(1).trim()
  return lines.some((l) => l !== '')
}

/** One screen row as the registry reads it: DIM cells already blanked in
 *  `text`, and whether the row had any DIM cell at all. */
export interface DraftRow {
  text: string
  dim: boolean
}

export function draftRow(line: IBufferLine, cell: IBufferCell, cols: number): DraftRow {
  let text = ''
  let dim = false
  for (let x = 0; x < Math.min(line.length, cols); x++) {
    line.getCell(x, cell)
    const ch = cell.getChars()
    if (cell.getWidth() === 0) continue
    if (cell.isDim() && ch !== '' && ch !== ' ') dim = true
    text += ch === '' || cell.isDim() ? ' ' : ch
  }
  return { text: text.trimEnd(), dim }
}

/** Columns a row uses, which is not its text length with wide characters. */
export function rowWidth(line: IBufferLine, cell: IBufferCell, cols: number): number {
  for (let x = Math.min(line.length, cols) - 1; x >= 0; x--) {
    if (line.getCell(x, cell)?.getChars().trim()) return Math.min(cols, x + cell.getWidth())
  }
  return 0
}

/**
 * SWA-88: the exact text of the draft in Claude Code's box, or `undefined`
 * whenever it cannot be read back without guessing. Only the unambiguous
 * case answers: ONE non-empty body row (`>`/`❯` marker, one space, text),
 * no DIM cell anywhere in the box (a blanked cell may have been part of the
 * text), and the row ending well before the right edge — a row that reaches
 * it may be cut off, and a draft over several rows cannot tell an Ink wrap
 * from a typed newline. The caller compares the result with the blocked
 * prompt's fingerprint and falls back on `undefined` or a mismatch, so
 * every doubt here costs only the automatic resubmit, never the user's text.
 */
export function promptBoxDraftText(rows: readonly DraftRow[], cols: number): string | undefined {
  const rules: number[] = []
  for (let i = rows.length - 1; i >= 0 && rules.length < 2; i--) {
    if (isHorizontalRule(rows[i].text)) rules.push(i)
  }
  if (rules.length < 2) return undefined
  const [bottom, top] = rules
  if (MORE_BELOW.test(rows[bottom].text.trim())) return undefined
  const body = rows.slice(top + 1, bottom)
  if (body.some((r) => r.dim)) return undefined
  const filled = body.filter((r) => r.text.trim() !== '')
  if (filled.length !== 1) return undefined
  let row = filled[0].text.trimEnd()
  // Older layouts draw side borders: `│ > text │`.
  if (row.trimStart().startsWith('│')) {
    row = row.trimStart().slice(1)
    if (row.endsWith('│')) row = row.slice(0, -1)
    row = row.trimEnd()
  }
  // Room left on the row: the draft provably ended here.
  if (row.length >= cols - EDGE_MARGIN) return undefined
  const start = row.trimStart()
  if (!PROMPT_MARKERS.has(start[0]) || start[1] !== ' ') return undefined
  const text = start.slice(2)
  return text.trim() === '' ? undefined : text
}

/** Columns kept free at the right edge for `promptBoxDraftText`. */
const EDGE_MARGIN = 4

/** Match a known paste, never infer an unknown draft. Terminal rows trim
 * the space at a word wrap. At each visible boundary allow that one space,
 * a typed newline, or a hard wrap inside a word. Account for every row and
 * every character, so a scrolled, truncated or collapsed paste never fits. */
export function matchesPastedRows(rows: readonly string[], pasted: string): boolean {
  let at = 0
  for (const row of rows) {
    if (at && (pasted[at] === '\r' || (pasted[at] === ' ' && !row.startsWith(' ')))) at++
    if (!row || !pasted.startsWith(row, at)) return false
    at += row.length
  }
  return at > 0 && at === pasted.length
}
