import { matchesPastedRows } from '@/lib/prompt-draft'

/**
 * SWA-96: is a Claude Code choice dialog (AskUserQuestion) showing with its
 * free-text row selected and still empty? The agent detector files every
 * such dialog under `blocked`, like a permission prompt, so dictation would
 * be refused (`insertRejection`) although the user is about to type an
 * answer into "Type something".
 *
 * Pure and strict on purpose: only the empty field is recognised (its label
 * is the placeholder), never a row that already holds text — a filled row
 * cannot be told apart from an ordinary option without guessing. Any doubt
 * answers false and the old refusal stands; a permission prompt
 * ("Do you want to proceed?") always answers false, since dictated text
 * there could answer it.
 *
 * The caller hands in the visible screen rows (bottom of the buffer).
 */
// The highlight marker sits at the left edge (at most two blanks); the
// continuation rows of a wrapped answer are indented further (five blanks),
// so one that happens to read "> 2." does not count (SWA-107).
const SELECTED_OPTION = /^ {0,2}[❯>]\s*(\d+)\.\s*(.*)$/
/** Indent of the continuation rows of a wrapped free-text answer. */
const CONTINUATION = /^ {5,}\S/
const FREE_TEXT_LABEL = /^type something\b/i

/** Permission and approval phrasing from the Claude manifest's blockers;
 *  any of them on screen vetoes, even if a question merely uses the words. */
const PERMISSION_MARKERS = [
  'do you want to',
  'would you like to',
  'waiting for permission',
  'allow this connection',
  'tab to amend',
  'ctrl+e to explain'
]

/**
 * SWA-107: shape of the open AskUserQuestion dialog as Claude Code's
 * PermissionRequest hook reported it (`hook/mod.rs::ChoiceQuestion`).
 */
export interface ChoiceQuestion {
  options: number
  multiSelect: boolean
}

/**
 * With `choice` (hook-confirmed dialog) the free-text row is recognised by
 * its NUMBER — `options + 1` — never by its content, so a filled field, a
 * long answer wrapped over several rows or a second dictation all still
 * count (SWA-107). The number must be unambiguous: if any question lists it
 * as an ordinary option (several questions with different option counts),
 * or any question is multi-select (other layout, not verified), the answer
 * is false. Without `choice` (older Claude Code, hook missing) the SWA-96
 * rule stands: only the empty "Type something" row.
 */
export function choiceFreeTextActive(rows: readonly string[], choice?: readonly ChoiceQuestion[]): boolean {
  const lower = rows.map((r) => r.toLowerCase())
  if (!lower.some((r) => r.includes('enter to select'))) return false
  const hits = rows.map((r, i) => ({ i, m: SELECTED_OPTION.exec(r) })).filter((h) => h.m !== null)
  // Exactly one highlighted option, or the layout is not the one we know.
  if (hits.length !== 1) return false
  const { i: at, m } = hits[0] as { i: number; m: RegExpExecArray }
  const hookShape = !!choice && choice.length > 0
  // With a hook-confirmed dialog the selected row and its indented
  // continuation rows hold the user's own answer: phrasing there must not
  // veto (SWA-107). Everything else — the question above, a footer below
  // ("Tab to amend") — is always checked, also without a separator.
  let end = at
  if (hookShape) {
    end = at + 1
    while (end < rows.length && CONTINUATION.test(rows[end])) end++
  }
  const checked = lower.filter((_, i) => i < at || i >= end)
  if (checked.some((r) => PERMISSION_MARKERS.some((mk) => r.includes(mk)))) return false
  if (choice && hookShape) {
    if (choice.some((q) => q.multiSelect)) return false
    // Which question's tab is showing is not known; only when every
    // question has the same option count is "options + 1" the free-text row
    // on every tab (else it can be another tab's "Chat about this").
    const options = choice[0].options
    if (choice.some((q) => q.options !== options)) return false
    return Number(m[1]) === options + 1
  }
  return FREE_TEXT_LABEL.test(m[2].trim())
}

/**
 * SWA-107: whether the selected row already holds text, so a further
 * dictation gets a separating space instead of being glued to the last word.
 * Only decides that space — never whether text may be written (that is
 * `choiceFreeTextActive`). Reads the selected row's first screen line; its
 * own trailing space is not visible (xterm trims), so at worst two spaces.
 */
export function choiceFreeTextFilled(rows: readonly string[]): boolean {
  const selected = rows.map((r) => SELECTED_OPTION.exec(r)).filter((m) => m !== null)
  if (selected.length !== 1) return false
  const content = selected[0][2].trim()
  return content.length > 0 && !FREE_TEXT_LABEL.test(content)
}

// Keep these in sync with live_blocked_form and dynamic_workflow_prompt
// in the Claude manifest. Dictation has its own, less restrictive UI rules.
const REMOTE_FOOTER = /^enter to select · (?:(?:tab\/)?arrow keys|arrows|↑\/?↓) to navigate · esc to cancel$/i
const REMOTE_PLACEHOLDER = /^type something(?:\.|\.{3}|…)?$/i
const REMOTE_VETO = [
  ...PERMISSION_MARKERS,
  'run a dynamic workflow?',
  'enter to confirm',
  'enter to select',
  'enter to set as default',
  'esc to cancel'
].map((marker) => marker.replace(/ /g, ''))

/**
 * A stale hook can outlive a redraw into a permission prompt. Remote Enter
 * requires the complete ordinary option list, the numbered empty free-text
 * row and a final select footer. Return exactly what the phone must confirm.
 */
export function remoteChoiceScreen(
  rows: readonly string[],
  choice?: readonly ChoiceQuestion[]
): string | undefined {
  return remoteChoice(rows, choice)?.question
}

/** Re-read exactly the same dialog after each Down and, finally, the paste.
 * The comparison key ignores only the moving highlight and the verified
 * text field. The independent confirmation path still needs an ordinary
 * option selected and a completely empty text field. */
export function remoteChoice(rows: readonly string[], choice?: readonly ChoiceQuestion[], pasted?: string) {
  if (choice?.length !== 1 || choice[0]?.multiSelect !== false) return
  const { options } = choice[0]
  if (!Number.isSafeInteger(options) || options < 1 || options > 9) return // hook/mod.rs::MAX_OPTIONS
  const screen = rows.join('\n')
  if (screen.length > 16000 || rows.some((row) => /[\r\n\u202a-\u202e\u2066-\u2069]/.test(row))) return

  const visible = rows.filter((row) => row.trim())
  const wrapped = !!rows[rows.lastIndexOf(visible[visible.length - 1]) - 1]?.trim()
  let footer = visible.pop()?.trim() ?? ''
  // A narrow pane wraps it onto the next row. Both together must be exactly
  // the footer.
  if (wrapped && !REMOTE_FOOTER.test(footer)) {
    const first = visible.pop()?.trim() ?? ''
    footer = REMOTE_FOOTER.test(first + footer) ? first + footer : first + ' ' + footer
  }
  if (!REMOTE_FOOTER.test(footer)) return
  let questionVisible = false
  let numbered = 0
  let selected = 0
  const context: string[] = []
  const answer: string[] = []
  for (const row of visible) {
    if (pasted !== undefined && numbered === options + 1 && CONTINUATION.test(row)) {
      answer.push(row.trimStart())
      continue
    }
    const highlight = SELECTED_OPTION.exec(row)
    if (!highlight && /^\s*[\u276f>]/.test(row)) return
    const match = highlight ?? /^ {0,4}(\d+)\.\s*(.*)$/.exec(row)
    if (!match) {
      if (!numbered) {
        // A tab title is not the question, nor is scrollback above it.
        questionVisible = !/[☐☑☒]/.test(row) && /[\p{L}\p{N}]/u.test(row)
      } else if (numbered >= options + 1 && !/^[─━-]+$/.test(row.trim())) return
      context.push(row)
      continue
    }
    const label = match[2].trim()
    numbered++
    if (!questionVisible || !label || match[1] !== String(numbered) || !/\.\s+\S/.test(row)) return
    if (highlight && selected) return
    if (highlight) selected = numbered
    context.push(numbered + '. ' + (numbered === options + 1 ? '' : label))
    if (numbered <= options) {
      if (FREE_TEXT_LABEL.test(label) || /^chat about this\b/i.test(label)) return
    } else if (numbered === options + 1) {
      if (pasted === undefined) {
        if (!REMOTE_PLACEHOLDER.test(label)) return
      } else {
        if (!highlight || REMOTE_PLACEHOLDER.test(label)) return
        answer.push(label)
      }
    } else {
      if (highlight) return
      if (numbered === options + 2 && !/^chat about this\b/i.test(label)) return
      if (numbered > options + 2) return
    }
  }
  if (!selected || numbered < options + 1) return
  if (pasted !== undefined && !matchesPastedRows(answer, pasted)) return
  // Only the verified answer itself and final footer are exempt from the
  // permission veto. Removing whitespace catches even a wrapped marker.
  const body = context.join('').toLowerCase().replace(/\s/g, '')
  if (REMOTE_VETO.some(marker => body.includes(marker))) return
  const steps = options + 1 - selected
  return { context: JSON.stringify([options, context]), steps, question: steps ? screen : undefined }
}
