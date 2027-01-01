import { questionView } from './codex-side-question'
import { remoteChoice, type ChoiceQuestion } from '@/lib/choice-freetext'
import { matchesPastedRows } from '@/lib/prompt-draft'
import { BLOCKED_FIELD_MS } from '@/lib/agent-state/hook-signal'
import { claudeInlineDialog, claudeRetryFooter, DECISION, MORE_ABOVE, MORE_BELOW, shortClaudeTitle } from '@/lib/agent-state/regions'

/** Read the live buffer, independent of where the desktop user scrolled.
 * Only candidate prompt rows need the more expensive DIM-cell scan. */
export interface RemoteScreen {
  rows: string[]
  cursor: number
  cols: number
  plain: (row: number) => string
  /** Occupied terminal columns, including double-width glyphs. */
  rowWidth?: (row: number) => number
  /** Xterm continued the previous row at the right edge. */
  wrapped?: (row: number) => boolean
  /** The row with every cell in a non-default colour blanked. Typed text
   * uses the default colour, Claude's argument hints do not. */
  typed?: (row: number) => string
  /** Column of the only inverse cell in the row: a cursor the CLI drew itself. */
  drawnCursor?: (row: number) => number | undefined
  choice?: readonly ChoiceQuestion[]
  /** Exactly one run of inverse cells on Claude's tab bar. */
  activeTab?: (row: number) => string | undefined
}

export interface RemoteInput {
  input: 'wait' | 'message' | 'answer'
  /** Local comparison only. Never include the context or positions on the wire. */
  context: string
  /** Claude's verified argument suggestions replace the permission-mode footer. */
  modeCovered?: true
  /** Private comparison data, never include the view in a response. */
  queue?: { view: string; shortcut?: 'claude' | 'codex'; count?: number }
  steps: number
  cols: number
  question?: string
  /** A live form can appear before the next detector tick. Local veto only. */
  menu?: boolean
  /** Claude's verified automatic retry on an empty field. Local only. */
  retry?: true
  /** The agent's own message field, when the screen proves that it is there.
   * Independent of the detector: without it something else has the pane. */
  composer?: Composer
  /** Codex only: numbered text at the cursor that could also be a list. It
   * may be cleared, never sent. */
  list?: Composer
}

export interface Composer {
  empty: boolean
  /** Local comparison only: the visible text without placeholders. */
  text: string
  /** The start of the text is out of view. */
  scrolled?: true
}

/** An agent reports an approval before its dialog is drawn. For that moment
 * the field on screen proves nothing: an Enter would answer the dialog. */
export function beforeDialog(live: RemoteInput, requestedAt: number | undefined, now: number): RemoteInput {
  if ((!live.composer && !live.list) || requestedAt === undefined || now - requestedAt >= BLOCKED_FIELD_MS) return live
  return { ...live, input: 'wait', composer: undefined, list: undefined, queue: undefined, retry: undefined }
}

/** Something other than the message field has the pane.
 * request: an agent waits for an approval. dialog: a menu, form or question.
 * other: nothing this version knows, for example a viewer. */
export interface HeldScreen {
  kind: 'request' | 'dialog' | 'other'
  /** Local comparison only: the rows a choice would be based on. */
  view: string
  /** Codex's transcript view closes with q. There Esc starts an edit. */
  quit?: true
  /** Claude scrolled above the active dialog. Only page keys are safe. */
  review?: true
}

/** A menu the CLI itself opened. Never a question or an approval. */
export interface RemoteMenu {
  /** Local comparison only: the rows a choice would be based on. */
  view: string
  /** The highlighted entry decides something or concerns permissions. */
  confirm: boolean
}

const CODEX_ANSWER = 'Type your answer (optional)'
const CODEX_PROGRESS = /^\s*Question \d+\/\d+ \(\d+ unanswered\)/
const CODEX_SUBMIT = /^enter to submit answer \| esc to interrupt$/i
const SHORTCUTS = /^(?:\S+ (?:for|\d+) agents? · )?\? for shortcuts(?:\s+(?:· )?\d{1,3}% context left)?$/i
// Codex's context counter, alone or in Swarmterm's status line presets.
const CONTEXT = /^(?:gpt-[\w.-]+(?: \w+){0,2}(?: fast)?\s+·\s+)?(?:\d{1,3}% context left|context \d{1,3}% left)(?:\s+·\s+[^?]+)?$/i
const MODEL_PATH = /^gpt-[\w.-]+(?: \w+){0,2}(?: fast)?\s+·\s+(?:[a-z]:\\|~[\\/])[^?]*$/i
const RULE = /^─{3,}$/
// Claude can print a label into the rule above its message field.
const TOP_RULE = /^─{3,}(?:$|.*─$)/
const CODEX_WARNING = /(?:^|\s+)⚠\s+\d+ warnings?\s+(?:·\s+)?f2 to view$/i
const CODEX_MODEL = /^(gpt-[\w.-]+(?: (?:terra|sol|luna|astra|codex|mini|nano|pro))?)(?: (none|minimal|low|medium|high|xhigh|max|ultra|persistent|default))?(?: fast)?$/i
const CODEX_STATUS = /^(?:gpt-[\w.-]+(?: \w+){0,2}(?: fast)?|context \d{1,3}% left|\d{1,3}% context left|(?:5h|weekly) \d{1,3}%(?: left)?|\d+(?:\.\d+)?[kmb]? (?:used|in|out|window))$/i
// A status line names the model first or after a separator, followed by the
// effort. Read only below a composer, never from prose.
const CLAUDE_MODEL = /(?:^|[|·]\s)((?:Opus|Sonnet|Haiku|Fable) \d+(?:\.\d+)?)(?: \([^)]*\))?(?: (low|medium|high|xhigh|max))?(?=\s|$)/
const MENU = /enter to |enter(?:\/esc)? (?:select|confirm)|esc back|esc to (?:cancel|close)|allow command|trust the contents|tab to amend|to navigate/i
// Footers of forms and menus, without spaces: a narrow pane wraps them.
const CONTROLS = /enter(?:to|\/esc)?(?:confirm|select|submitanswer|submitall|setasdefault|save)|escto(?:cancel|close|goback|exit|dismiss)|(?<!d)escback|tabtoamend|ctrl\+etoexplain/
const APPROVAL = /(?:allowcommand\?|doyouwanttoproceed\?|doyoutrustthecontentsofthisdirectory\?|\[y\/n\])$/
const NUMBERED = /^\d+\.\s+\S/

function highlightedMenu(rows: readonly string[], marker: number, verifiedPaste: boolean) {
  const label = rows[marker].trim().slice(1).trim()
  const numbered = NUMBERED.test(label)
  const decision = DECISION.test(label)
  if (!numbered && !decision) return false
  // Claude may have drawn only the question and its first highlighted Yes.
  // A matching paste must never override an approval or a decision pair.
  const above = rows.slice(Math.max(0, marker - 5), marker).join('').toLowerCase().replace(/\s/g, '')
  if (APPROVAL.test(above) || (numbered && decision)) return true
  const neighbors = [rows[marker - 1] ?? '', ...rows.slice(marker + 1)]
  if (decision) return neighbors.some(row => DECISION.test(row.trim()))
  return !verifiedPaste && neighbors.some(row => NUMBERED.test(row.trim()))
}

// Inspect the controls below the latest prompt/highlight, not the agent's
// transcript. A permission or trust menu may have only a numbered list
// (no footer), and a narrow pane can split a shortcut across several rows.
function liveMenu(rows: readonly string[], marker?: number) {
  const below = rows.slice((marker ?? -1) + 1).map(row => row.trim()).filter(Boolean)
  const footer = below.slice(-5).join('').toLowerCase().replace(/\s/g, '')
  if (CONTROLS.test(footer)) return true
  return APPROVAL.test(footer) || (marker !== undefined && highlightedMenu(rows, marker, false))
}

// Codex collapses pastes over 1000 characters. Its question overlay caps
// the composer height, so reserve a row for word wrapping and leave space
// at the sides for numbering, indentation and the cursor.
export function canReadBack(field: RemoteInput, body: string): boolean {
  const width = field.cols - 10
  if (field.input === 'wait' || width < 1 || body.length > 1000 || /[\t\p{Cf}\p{Zl}\p{Zp}]/u.test(body)) return false
  if (field.input === 'answer' && (/^type something[.…]*$/i.test(body) || body === CODEX_ANSWER)) return false
  let lines = 0
  for (const line of body.split('\r')) {
    if (!line || line !== line.trim()) return false
    // Budget two columns for non-Latin characters, including emoji.
    let cells = 0
    for (const ch of line) cells += ch.codePointAt(0)! > 0xff ? 2 : 1
    lines += Math.ceil(cells / width)
  }
  return lines <= 4
}

const squash = (text: string) => text.toLowerCase().replace(/\s/g, '')

const markerAt = (row: string) => row.length - row.trimStart().length

/** Claude's login is a separate field. A quoted prompt, a previous login
 * above the chat, or a code already present must never accept a paste.
 * Inspect the original cells, since a masked or dim value is not empty. */
export function isClaudeLoginCode({ rows, cursor, drawnCursor, choice }: RemoteScreen): boolean {
  if (choice?.length) return false
  const lines = rows.map(row => row.trim())
  const field = lines.lastIndexOf('>')
  if (field < 0 || squash(lines.slice(field + 1).join('')) !== 'esctocancel') return false
  const drawn = drawnCursor?.(field)
  if (drawn === undefined ? cursor !== field : drawn !== markerAt(rows[field]) + 2) return false

  const title = lines.lastIndexOf('Login', field - 1)
  if (title < 0) return false
  const previous = lines.slice(0, title).filter(Boolean).at(-1)
  if (previous && !/^(?:─{3,}|▔{3,})$/.test(previous)) return false
  const body = lines.slice(title + 1, field).filter(Boolean)
  const url = body.findIndex(row => row.startsWith('https://'))
  if (url < 1 || !/^browserdidn['’]topen\?usetheurlbelowtosignin\(ctocopy\)$/.test(squash(body.slice(0, url).join(''))))
    return false
  // The URL and the copy instructions wrap independently. Keep the URL
  // local and require the exact site and path, including the query boundary.
  const hint = body.findIndex((row, i) => i > url && /^(?:hold shift|paste code)/i.test(row))
  if (hint < 0 || !/^https:\/\/claude\.ai\/oauth\/authorize\?[a-zA-Z0-9._~:/@!$&'()*+,;=%-]+$/.test(body.slice(url, hint).join('')))
    return false
  return /^(?:holdshiftwhileselectingtouseyourterminal['’]snativecopy)?pastecodehereifprompted$/.test(
    squash(body.slice(hint).join('')))
}

/** The text behind the marker of a prompt row, without its placeholder. The
 * marker is found in the full row: it can be dim. A CLI that draws its own
 * cursor inverts the first placeholder cell, which therefore is not DIM. */
function fieldText({ rows, plain, drawnCursor }: RemoteScreen, row: number) {
  const start = markerAt(rows[row]) + 1
  const text = plain(row).slice(start)
  const at = (drawnCursor?.(row) ?? -1) - start
  const placeholder = at >= 0 && !text.slice(0, at).trim() && !text.slice(at + 1).trim() &&
    !!rows[row].slice(start + at + 1).trim()
  return placeholder ? '' : text
}

function matchesPrompt(screen: RemoteScreen, start: number, end: number, pasted?: string) {
  const { rows, plain } = screen
  const first = rows[start]
  const offset = markerAt(first)
  // The disabled composer also dims its marker. A typed placeholder or a
  // draft surviving host reattach must never look like an empty field.
  if (pasted === undefined) return end === start && plain(start)[offset] === first[offset] && !fieldText(screen, start).trim()
  const parts: string[] = []
  for (let i = start; i <= end; i++) {
    // ConPTY can paint literal spaces through the cursor or right edge.
    // draftRow already removes them. Keep indentation and all other cells.
    const row = rows[i].replace(/ +$/, '')
    if (plain(i) !== row || (i !== start && !row.startsWith(' '.repeat(offset + 2)))) return false
    parts.push(row.slice(offset + 2))
  }
  return matchesPastedRows(parts, pasted)
}

// Check the complete footer before any layout or truncation fallback.
// Even a split permission hint must veto Enter when another badge follows.
function safeCodexFooter(rows: string[]) {
  const text = rows.join(' ')
  const flat = squash(text)
  return !MENU.test(text) && !CONTROLS.test(flat) && !REQUEST.test(flat) && !APPROVAL.test(flat) && !VIEWER.test(flat) &&
    !/[?›»❯>|]/.test(text) && !/\b(?:enter|esc|tab|ctrl|confirm|approve|allow|trust|select|deny|cancel|press)\b/i.test(text) &&
    !/(?:^|\s)\d+[.)]\s+\S/.test(text) && !rows.some(line => DECISION.test(line))
}

function codexFooter(rows: string[], pasted?: string, framed = false, fullWidth = false) {
  // Codex can put its wrapped status inside extra rules. Ignore only empty
  // separators, so controls above or below the status still veto a message.
  if (framed) rows = rows.filter(row => !RULE.test(row))
  // A warning can share the shortcut row or wrap onto its own row.
  const tail = rows.pop()?.replace(CODEX_WARNING, '').trimEnd()
  if (tail) rows.push(tail)
  const last = rows.at(-1) ?? ''
  const shortcuts = SHORTCUTS.test(last)
  // During generation Codex replaces its shortcut hint. Only accept that
  // footer below a ruled composer, never on a question or approval screen.
  if (framed && /^(?:← (?:for|\d+) agents? · )?esc to interrupt$/i.test(last)) {
    rows.pop()
    if (!rows.length) return true
  }
  // A narrow pane leaves out the shortcuts.
  if (shortcuts || !last || /^← (?:for|\d+) agents?$/.test(last)) rows.pop()
  if (!rows.length) return pasted !== undefined || shortcuts
  if (framed && !safeCodexFooter(rows)) return false
  // With the autocomplete list open a long absolute path and the turn
  // title can wrap at the separator into a second status line.
  if (framed && rows.length === 2 && MODEL_PATH.test(rows[0]) &&
      / ·$/.test(rows[0]) && /^[\p{L}\p{N}_. -]+$/u.test(rows[1]) &&
      !NUMBERED.test(rows[1]) && !rows.some(row => MENU.test(row)) &&
      !CONTROLS.test(squash(rows.join('')))) return true
  // The configurable status line can wrap or truncate any widget. With
  // two full-width rules, an enabled cursor marker and an empty field
  // (or our exact paste), the first model cell identifies the composer.
  if (framed && rows.length <= 6) {
    if (fullWidth && CODEX_MODEL.test(rows[0].split(/\s+·(?:\s+|$)/)[0])) return true
    // Cropped frames need positive evidence for every custom widget.
    const [model, ...items] = rows.join(' ').replace(/(?:\s+\[Main\])?\s+\[default\]$/, '').split(/\s+·\s+/)
    if (CODEX_MODEL.test(model) && items.every((part, i) => CODEX_STATUS.test(part) ||
      /^~?\$[\d,]+(?:\.\d+)?[kmb]?$/i.test(part) ||
      (i < 2 && /^[\p{L}\p{N}_.@/+-]+$/u.test(part)) ||
      (part.endsWith('…') && i === items.length - 1))) return true
  }
  return rows.every(row => {
    if (MENU.test(row)) return false
    // A narrow pane wraps before a separator.
    const parts = row.replace(/^·\s+/, '').split(/\s+·\s+/)
    // A narrow pane cuts the last part off.
    if (parts.length > 1 && parts[parts.length - 1].endsWith('…')) parts.pop()
    return CONTEXT.test(row) || MODEL_PATH.test(row) || parts.every(part => CODEX_STATUS.test(part))
  })
}

// Codex renders completions above the prompt, outside the footer. Only
// allow a highlighted command or goal argument that exactly matches the
// approved text. In particular, "/goal c" can highlight "clear".
function conflictingCompletion(rows: string[], top: number, pasted: string) {
  for (let i = top - 1; i >= 0 && rows[i].trim(); i--) {
    const selected = rows[i].trim().match(/^[›»]\s+(\S+)/)?.[1]
    if (selected) return selected !== pasted && pasted.split(' ')[0] + ' ' + selected !== pasted
  }
  return false
}

// An incomplete question can already show a dim placeholder with the same
// marker and cursor as an empty message. Check the candidate row itself too:
// the previous chat box's lower rule may still hide it from a bottom-up scan.
function codexAnswerPrompt(rows: readonly string[], plain?: RemoteScreen['plain'], from = rows.length - 1) {
  for (let i = from; i >= 0; i--) {
    const row = rows[i].trim()
    if (/^[›»]/.test(row)) {
      if (!/^[›»]\s+(?:Type your answer \(optional\)|Add notes|Select an option to add notes)$/i.test(row)) return false
      // Real typed text can say "Add notes" too. The dim cells of a
      // placeholder or the form's progress line distinguish those cases.
      if (!plain || plain(i).trim() !== row) return true
      for (let j = i - 1; j >= 0; j--) {
        if (CODEX_PROGRESS.test(rows[j])) return true
        if (/^\s*(?:[›»]|─{3})/.test(rows[j])) break
      }
      return false
    }
    if (RULE.test(row)) break
  }
  return false
}

function codexSubmit(rows: readonly string[]) {
  const parts = rows.map(row => row.trim())
  while (parts.length && !parts.at(-1)) parts.pop()
  const end = parts.pop() ?? ''
  if (CODEX_SUBMIT.test(end)) return !parts.some(Boolean)
  const first = parts.pop()
  return !!first && !parts.some(Boolean) && (CODEX_SUBMIT.test(first + end) || CODEX_SUBMIT.test(first + ' ' + end))
}

function codexField(screen: RemoteScreen, pasted?: string) {
  const { rows, cursor } = screen
  let start = cursor
  if (pasted !== undefined) while (start > 0 && !/^\s*[›»]/.test(rows[start])) start--
  const prompt = rows[start]?.trim()
  if (!prompt || !/^[›»](?: |$)/.test(prompt) || !matchesPrompt(screen, start, cursor, pasted)) return
  const tail = rows.slice(cursor + 1)
  if (codexSubmit(tail)) {
    // Codex request_user_input also accepts pastes as *notes* on a selected
    // option. Enter would commit both. Only its single freeform layout has
    // this placeholder, progress line and plain Enter/interrupt footer.
    if (pasted === undefined && prompt !== '› ' + CODEX_ANSWER) return
    const header = rows.map(row => row.trim()).lastIndexOf('Question 1/1 (1 unanswered)')
    if (header < 0 || header >= start) return
    const question = rows.slice(header + 1, start).filter(row => row.trim())
    if (!question.length || question.some(row => CODEX_PROGRESS.test(row) || /^\s*(?:[›»❯>]|\d+\.)/.test(row) ||
        MENU.test(row) || /permission/i.test(row)) ||
        APPROVAL.test(squash(question.join('')))) return
    return { input: 'answer' as const, context: JSON.stringify(question) }
  }
  if (codexAnswerPrompt(rows, screen.plain, start) || codexAnswerPrompt(rows, screen.plain)) return
  const after = tail.map(row => row.trim()).filter(Boolean)
  // A numbered list is ordinary text only after matching the complete
  // non-dim paste through the cursor and ruling out approval controls.
  if (pasted !== undefined && highlightedMenu(rows, start, true)) return
  // Newer Codex encloses the composer in rules. Pin that layout through
  // the redraw even when the shortcut hint disappears after a paste.
  const framed = RULE.test(rows[cursor + 1]?.trim() ?? '')
  if (framed && !RULE.test(rows[start - 1]?.trim() ?? '')) return
  if (pasted?.startsWith('/') && conflictingCompletion(rows, framed ? start - 1 : start, pasted)) return
  const fullWidth = framed && rows[start - 1].length === screen.cols && rows[cursor + 1].length === screen.cols
  if (codexFooter(framed ? after.slice(1) : after, pasted, framed, fullWidth))
    return { input: 'message' as const, context: framed ? 'box' + prompt[0] : prompt[0] }
}

type Field = {
  start: number
  end: number
  footer: string[]
  /** The draft is taller than the field and its marker row is out of view. */
  scrolled?: boolean
  /** Rows below the visible ones are out of view. */
  hiddenBelow?: boolean
  /** The pane ends inside the field: neither its lower rule nor keys of a
   * dialog could be seen. */
  cut?: boolean
}
// Text that starts with "!" is a shell command. The CLI moves that character
// into the marker of its field.
const SHELL = /^\s*!/

function field(rows: readonly string[], start: number, end: number): Field {
  return { start, end, footer: rows.slice(end + 1).map(row => row.trim()).filter(Boolean) }
}

/** Claude indents every row of a draft but the first. A highlighted choice
 * of a dialog has a marker. */
const hangs = (row: string) => !row.trim() || (row.startsWith('  ') && !/^\s*[❯›]/.test(row))

function claudeFrame({ rows, cursor, rowWidth }: {
  rows: readonly string[]; cursor: number; rowWidth?: RemoteScreen['rowWidth']
}): Field | undefined {
  /** `closed`: does a lower rule prove that the frame is complete? */
  function inside(top: number, bottom: number, closed: boolean) {
    const scrolled = MORE_ABOVE.test(rows[top].trim())
    if (top >= bottom - 1 || !(scrolled ? rows.slice(top + 1, bottom).every(hangs)
      : (closed ? /^\s*[❯!](?:[ \u00a0]|$)/ : /^❯[ \u00a0]/).test(rows[top + 1]))) return
    return { ...field(rows, top + 1, bottom - 1), scrolled, hiddenBelow: closed && MORE_BELOW.test(rows[bottom].trim()) }
  }
  // In a short pane a tall draft pushes the lower rule out of view. Such a
  // field reaches the last row and the CLI's cursor is in it.
  const last = rows.reduce((found, row, i) => TOP_RULE.test(row.trim()) ? i : found, -1)
  const open = last >= 0 && cursor > last && (rows[rows.length - 1].trim() || cursor === rows.length - 1)
    ? inside(last, rows.length, false) : undefined
  if (open && rows.slice(open.start + 1).every(hangs)) return { ...open, cut: true }
  // A status line below the field can draw rules of its own.
  for (let bottom = rows.length - 1; bottom > 1; bottom--) {
    const row = rows[bottom].trim()
    if (!RULE.test(row) && !MORE_BELOW.test(row)) continue
    let top = bottom - 1
    while (top >= 0 && !TOP_RULE.test(rows[top].trim())) {
      if (shortClaudeTitle(rows, top, row, rowWidth)) break
      top--
    }
    if (top < 0) return
    const found = inside(top, bottom, true)
    if (found) {
      found.footer.shift()
      return found
    }
  }
}

function retryComposer({ rows, wrapped }: Pick<RemoteScreen, 'rows' | 'wrapped'>, frame: Field) {
  // Field.footer has already lost indentation and blank lines.
  const first = frame.end + 2
  return !frame.cut && !frame.hiddenBelow && frame.footer.some(row => row.includes('⚠')) &&
    claudeRetryFooter(rows.slice(first), wrapped && (i => wrapped(first + i))) &&
    (frame.scrolled || (!highlightedMenu(rows, frame.start, false) &&
      rows.slice(frame.start + 1, frame.end + 1).every(hangs)))
}

// The permission mode, for as long as the footer shows it. Editing hides the
// shortcut hint, a collapsed paste replaces the whole row. Hints and custom
// status lines around it say nothing about the field.
function claudeMode(footer: readonly string[]) {
  for (const row of footer) {
    const mode = /(?:^|\s)(?:⏸|⏵⏵) ?([a-z][a-z ]*?)(?: mode)? on(?=\s|$)/.exec(row)
    if (mode) return mode[1]
  }
  return ''
}

// Any command can carry a coloured argument hint, also wrapped over several
// rows. Text in the default colour behind the command was typed: no match.
function hintedCommand({ rows, plain, typed }: RemoteScreen, start: number, end: number, pasted: string) {
  const offset = markerAt(rows[start]) + 2
  if (!typed || !plain(start).slice(offset).startsWith(pasted + ' ')) return false
  if (typed(start).slice(offset + pasted.length).trim()) return false
  for (let i = start + 1; i <= end; i++) if (typed(i).trim()) return false
  return true
}

// After a trailing space Claude shows candidates instead of the mode.
// Require the command's own completion list, not just a missing status line.
function argumentList(footer: readonly string[], pasted?: string) {
  if (!footer.length || !pasted) return false
  const command = pasted.split(' ', 1)[0]
  if (command === '/model') return /^(?:default|opus|sonnet|haiku|fable|claude-[\w.-]+)(?:\s|$)/i.test(footer[0])
  if (command === '/effort') return /^(?:low|medium|high|xhigh|max|auto|ultracode)(?:\s|$)/i.test(footer[0])
  return false
}

function claudeField(screen: RemoteScreen, own: Composer, queued: boolean, pasted?: string) {
  const found = claudeFrame(screen)
  // Rows out of view cannot be compared.
  if (!found || found.scrolled || found.hiddenBelow) return
  const { start, end, footer } = found
  if (SHELL.test(screen.rows[start])) return
  // Ink paints these usage hints as regular non-dim cells. Verify the
  // complete literal row including the hint, never a prefix match.
  const suggestions = argumentList(footer, pasted)
  const usage = pasted === '/goal' ? '  [<condition> | clear]' : pasted === '/context' ? '  [all]'
    : suggestions && pasted === '/model' ? '  [model]'
    : suggestions && pasted === '/effort' ? '  [low|medium|high|xhigh|max|auto]' : undefined
  if (!matchesPrompt(screen, start, end, pasted) &&
      !(usage && start === end && matchesPrompt(screen, start, end, pasted + usage)) &&
      !(suggestions && pasted === '/effort' && matchesPrompt(screen, start, end,
        '/effort  <low|medium|high|xhigh|max|auto|ultracode [on|off]>')) &&
      !(pasted?.startsWith('/') && hintedCommand(screen, start, end, pasted))) return
  // Pin the mode across readback so Enter cannot follow a mode change.
  const mode = claudeMode(footer)
  return { input: 'message' as const, context: ('❯ ' + mode).trim(),
    ...(own.empty && !queued && pasted === undefined && retryComposer(screen, found) ? { retry: true as const } : {}),
    ...(!mode && suggestions ? { modeCovered: true as const } : {}) }
}

// Rows of one message hang below its marker.
function continues(rows: readonly string[], start: number, row: number) {
  return row < rows.length && !!rows[row].trim() && !RULE.test(rows[row].trim()) &&
    rows[row].search(/\S/) >= rows[start].search(/\S/) + 2
}

// A message field without its frame: the last marker and what hangs below.
// Only trusted while it is empty or shows exactly what was just pasted.
function openField(rows: readonly string[], marker: RegExp): Field | undefined {
  let start = rows.length - 1
  while (start >= 0 && !marker.test(rows[start])) start--
  if (start < 0) return
  let end = start
  while (continues(rows, start, end + 1)) end++
  return field(rows, start, end)
}

function codexFrame(screen: RemoteScreen, marker = /^(?:\s*[›»]|!)/): Field | undefined {
  const { rows, cursor } = screen
  const found = openField(rows.slice(0, cursor + 1), marker) ?? openField(rows, marker)
  if (!found) return
  let { start, end } = found
  while (continues(rows, start, end + 1)) end++
  // A draft can contain empty lines. The cursor is inside the field unless
  // only the footer is left below it. Unindented rows are the transcript.
  if (cursor > end && rows.slice(cursor + 1).some(row => row.trim()) &&
      rows.slice(end + 1, cursor + 1).every((row, i) => !row.trim() || continues(rows, start, end + 1 + i))) end = cursor
  // A shell command has its own marker, but so may a line of output. Later
  // lines of a message are indented.
  if (rows[start].startsWith('!') && (cursor < start || cursor > end)) return codexFrame(screen, /^\s*[›»]/)
  return field(rows, start, end)
}

function composer(agent: string, screen: RemoteScreen, pasted?: string): Composer | undefined {
  const found = findField(agent, screen, pasted)
  return found?.list ? undefined : found
}

/** `list`: see RemoteInput. Not proven to be the message field. */
function findField(agent: string, screen: RemoteScreen, pasted?: string): Composer & { list?: true } | undefined {
  const { rows } = screen
  const read = ({ start, end, scrolled, hiddenBelow }: Field): Composer => {
    const text: string[] = []
    for (let i = start; i <= end; i++) {
      // An empty shell field would run a message as a command. Keep its marker.
      const first = i === start && !scrolled
      const shell = first && SHELL.test(rows[i]) ? '!' : ''
      text.push(shell + (first ? fieldText(screen, i).trimEnd() : screen.plain(i)))
    }
    return { empty: !scrolled && !hiddenBelow && !text.join('').trim(), text: text.join('\n'), ...(scrolled ? { scrolled } : {}) }
  }
  if (agent === 'claude-code') {
    const frame = claudeFrame(screen)
    if (frame?.cut) {
      const cut = read(frame)
      const ours = pasted !== undefined && holdsPaste(cut, pasted)
      return !frame.scrolled && highlightedMenu(rows, frame.start, ours) ? undefined : cut
    }
    if (frame && !frame.scrolled) {
      // The ruled message field uses a non-breaking space after its
      // marker. This also distinguishes a real numbered draft from
      // partially drawn options. A decision pair always vetoes the field.
      const typed = /^\s*❯\u00a0/.test(rows[frame.start]) || (pasted !== undefined && holdsPaste(read(frame), pasted))
      if (highlightedMenu(rows.slice(frame.start, frame.end + 1), 0, typed)) return
    }
    // Hints and custom status lines are fine. Keys of a form, numbered
    // choices or a highlighted row below the field could take the Enter.
    if (frame && !screen.choice?.length && retryComposer(screen, frame)) return read(frame)
    if (frame) {
      // An altered timer can also lose its Esc hint. Never treat it as
      // an ordinary custom status line after the strict check failed.
      const footer = squash(frame.footer.join(''))
      if (CONTROLS.test(footer) || footer.includes('continuingautomaticallyat') ||
          frame.footer.some(row => NUMBERED.test(row) || /^(?:[❯›]|▔{3})/.test(row))) return
      return read(frame)
    }
    if (rows.some(row => /^▔{3}/.test(row.trim()))) return
  } else if (agent !== 'codex') return
  else if (codexAnswerPrompt(rows, screen.plain)) return
  // A layout known in every detail needs no weaker proof.
  else if (codexField(screen, pasted)?.input === 'message') return { empty: pasted === undefined, text: pasted ?? '' }
  const found = agent === 'codex' ? codexFrame(screen) : openField(rows, /^\s{0,2}❯(?:[ \u00a0]|$)/)
  if (!found) return
  const { start, end, footer } = found
  if (agent === 'codex' && codexAnswerPrompt(rows, screen.plain, start)) return
  const live = read(found)
  const ours = pasted !== undefined && holdsPaste(live, pasted)
  let typed = ours
  if (agent === 'codex') {
    // Codex dims the marker of a field that takes no input.
    if (screen.plain(start)[markerAt(rows[start])] !== rows[start].trim()[0]) return
    const inside = screen.cursor >= start && screen.cursor <= end
    if (VIEWER.test(squash(footer.join(''))) || (!live.empty && !inside)) return
    // Its status line and a list never share the screen.
    typed = ours ? screen.cursor === end : codexFooter(footer.filter(row => !RULE.test(row)))
  }
  const below = squash(footer.join(''))
  // Codex names every key of a list in its footer. Its own prompt has none.
  if (CONTROLS.test(below) || APPROVAL.test(below) ||
      (agent === 'codex' && footer.some(row => MENU.test(row) || NUMBERED.test(row)))) return
  // Numbered lines are ordinary text only with proof that they were typed.
  if (highlightedMenu(rows, start, typed))
    return agent === 'codex' && !live.empty && !highlightedMenu(rows, start, true) ? { ...live, list: true } : undefined
  if (agent === 'claude-code' && !live.empty && !ours) return
  return live
}

// Codex's transcript view repeats old prompts with their marker.
const VIEWER = /toscroll.*qtoquit/
const isViewer = (agent: string, rows: readonly string[]) =>
  agent === 'codex' && VIEWER.test(squash(rows.filter(row => row.trim()).slice(-5).join('')))

const TOKEN = /\[(?:pasted(?:text|content)|image|\.\.\.truncatedtext)[^\]]*\]/g
const letters = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, '')

/** Does the field show our paste? It started empty and nobody typed since,
 * so this only has to tell our text from another screen. CLIs collapse long
 * pastes ("[Pasted text #1 +3 lines]"), scroll them and repaint symbols. */
export function holdsPaste({ empty, text }: Composer, body: string) {
  if (empty) return false
  const whole = letters(squash(body))
  const shown = squash(text)
  const parts = shown.split(TOKEN).map(letters)
  if (!whole) return true
  let at = 0
  for (const part of parts) {
    const found = whole.indexOf(part, at)
    if (found < 0) return false
    at = found + part.length
  }
  // Without a token the end must be visible, or the paste is still arriving.
  return parts.length > 1 || (parts[0] !== '' && whole.endsWith(parts[0]))
}

// Queues belong immediately above an empty composer. Ignore examples in
// the transcript, earlier turns, and shortcuts not advertised by this CLI.
function cliQueue(agent: string, screen: RemoteScreen): RemoteInput['queue'] {
  const { rows } = screen
  if (agent === 'claude-code') {
    const frame = claudeFrame(screen)
    if (!frame || frame.scrolled || frame.cut || frame.hiddenBelow) return
    const hint = squash(rows.slice(frame.start, frame.end + 1).join(''))
    if (!/^❯pressuptoeditqueuedmessages(?:,entertosendthemnow)?$/.test(hint)) return
    const above = rows.slice(Math.max(0, frame.start - 14), frame.start - 1)
    const at = above.map(row => /^\s*⎿\s*Queued\b/.test(row)).lastIndexOf(true)
    if (at < 0) return { view: hint }
    let label = squash(above[at])
    for (const row of above.slice(at + 1, at + 3)) {
      if (!/^\s+\S/.test(row)) break
      label += squash(row)
    }
    const message = above.slice(0, at)
    const first = message.map(row => /^❯/.test(row)).lastIndexOf(true)
    const view = JSON.stringify([hint, message.slice(Math.max(0, first)), label])
    return { view, ...(label === '⎿queued·ctrl+xctrl+stosendnow' ? { shortcut: 'claude' as const } : {}) }
  }
  if (agent !== 'codex') return
  const frame = codexFrame(screen)
  if (!frame || !frame.start || !RULE.test(rows[frame.start - 1].trim())) return
  const above = rows.slice(0, frame.start - 1)
  // Codex can leave one spacer between its queue and the composer's rule.
  if (above.at(-1)?.trim() === '') above.pop()
  const at = above.map(row => /^\s*•\s+(?:Messages|Queued)\b/.test(row)).lastIndexOf(true)
  if (at < 0) return
  const block = above.slice(at)
  const first = block.findIndex(row => /^\s+↳/.test(row))
  // A wrapped entry hangs under its text. Other intervening rows can
  // belong to a newer turn and invalidate the queue.
  if (first < 1 || block.slice(first).some(row => !/^(?:\s+↳| {4,}\S)/.test(row))) return
  const title = squash(block.slice(0, first).join(''))
  const steer = title === '•messagestobesubmittedafternexttoolcall(pressesctointerruptandsendimmediately)'
  if (!steer && !['•messagestobesubmittedafternexttoolcall', '•messagestobesubmittedatendofturn', '•queuedfollow-upinputs'].includes(title)) return
  return { view: JSON.stringify(block), count: block.filter(row => /^\s+↳/.test(row)).length,
    ...(steer ? { shortcut: 'codex' as const } : {}) }
}

/** Esc closes a Claude dialog without ending its hook. Only the detector
 * may look past that shape to retire it after sustained composer evidence.
 * The ordinary Remote paths still require the live hook to clear. */
export function detectorMessageField(agent: string, screen: RemoteScreen): boolean {
  const view = agent === 'claude-code' && screen.choice ? { ...screen, choice: undefined } : screen
  return !!remoteInput(agent, view).composer
}

/** The same positive screen proof is needed twice, first empty and then
 * with exactly our paste. A detector's blocked flag alone proves neither. */
export function remoteInput(agent: string, screen: RemoteScreen, pasted?: string): RemoteInput {
  const { rows, choice, cols } = screen
  if (reviewing(agent, rows)) return { input: 'wait', steps: 0, cols, context: '' }
  if (agent === 'claude-code' && claudeInlineDialog(rows))
    return { input: 'wait', steps: 0, cols, context: '', menu: true }
  const takingInput = questionTakesInput(agent, screen)
  const own = takingInput ? undefined : composer(agent, screen, pasted)
  const queue = own?.empty && !choice?.length ? cliQueue(agent, screen) : undefined
  if (agent === 'claude-code' && choice) {
    const dialog = remoteChoice(rows, choice, pasted)
    if (dialog) return { input: 'answer', cols, ...dialog }
  } else if (!takingInput || agent === 'codex') {
    const field = agent === 'codex' ? codexField(screen, pasted)
      : agent === 'claude-code' && own ? claudeField(screen, own, !!queue, pasted) : undefined
    if (field && (!takingInput || field.input === 'answer'))
      return { ...field, cols, steps: 0, ...(field.input === 'message' ? { composer: own, queue } : {}) }
  }
  if (takingInput) return { input: 'wait', steps: 0, cols, context: questionView(agent, screen), menu: true }
  // Even an unrecognised menu can change selection without a key from
  // this renderer. Retain marker positions only, never the draft.
  const markers = rows.map((row, i) => /^\s*[›»❯>]/.test(row) ? i : -1).filter(i => i >= 0)
  const found = own ? undefined : findField(agent, screen, pasted)
  return {
    input: 'wait', steps: 0, cols, context: markers.join(','), composer: own, queue,
    ...(found ? { list: { empty: found.empty, text: found.text } } : {}),
    menu: !own && (!!choice?.length || liveMenu(rows, markers.at(-1)) || (agent === 'codex' && codexAnswerPrompt(rows, screen.plain))),
  }
}

// This veto is deliberately broader than form recognition. A partially painted
// question still owns input even when we cannot safely offer answer controls.
function questionTakesInput(agent: string, { rows, choice }: Pick<RemoteScreen, 'rows' | 'choice'>) {
  if (agent === 'claude-code') return !!choice?.length || rows.some(r => /^\s*Ask(?: · |  .+   Submit\s*$)/.test(r)) &&
    /(?:spacetotoggle|entertoselect)·esctocancel$/.test(squash(rows.slice(-5).join('')))
  if (agent !== 'codex') return false
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i].trim()
    if (/^enter (?:submit|send|next)\s+(?:⌃|ctrl\+)\] skip/i.test(r) ||
        CODEX_PROGRESS.test(r) || /^(?:Questions · )?\d+ of \d+$/.test(r)) return true
    // A newer regular composer ends evidence from a previous question.
    if (/^[›»]/.test(r) && !/^[›»]\s+(?:\d+\.|Add notes|Type your answer|Select an option to add notes)/.test(r)) break
    if (RULE.test(r)) break
    if (/^› \d+\. /.test(r) && rows.slice(i + 1).some(row => /^ +\d+\. Other(?: \(write an answer\))?\s*$/.test(row))) return true
  }
  return false
}

// Claude's Page Up replaces the entire dialog with scrollback. Any input
// fields or highlighted choices above this footer belong to old output.
function reviewing(agent: string, rows: readonly string[]) {
  if (agent !== 'claude-code') return false
  const footer = rows.slice(-5).join('').replace(/\s/g, '').toLowerCase()
  return footer.endsWith('waitingforyouranswer(ctrl+end)↓')
}

// Requests that only an agent's turn or a startup check can raise. Their
// wording vetoes menu keys wherever it is visible in the live menu.
const REQUEST = /doyouwantto|wouldyouliketo(?:proceed|run|make|grant|allow)|claudewantsto|readytocode|doyoutrust|trustthisfolder|trustthecontents|allowcommand|waitingforpermission|allowthisconnection|tabtoamend|ctrl\+etoexplain|runadynamicworkflow|\[y\/n\]|tellcodexwhattodo|andtellclaude|newmcpserver|mcpserversfound|bypasspermissionsmode|yes,proceed|don[’']taskagain|confirmoresctocancel|entertosubmita(?:nswer|ll)|submit\|esc|allowthe\S{0,60}?(?:server|tool|app(?!ro))|torun(?:the)?tool|allowfor|alwaysallow/
const SENSITIVE = /permission|full access|bypass|sandbox|approv|trust|auto mode/i

// The same without questions, which anyone may answer from the phone.
const AGENT_QUESTION = /entertosubmita(?:nswer|ll)/

/** What has the pane while its message field is gone? `requested` is the
 * agent's own report of an open permission prompt. */
export function heldScreen(agent: string, screen: RemoteScreen, requested = false): HeldScreen | undefined {
  const { rows, choice } = screen
  if ((agent !== 'claude-code' && agent !== 'codex') || !rows.some(row => row.trim())) return
  if (reviewing(agent, rows)) return { kind: 'request', review: true, view: JSON.stringify(rows) }
  const inline = agent === 'claude-code' && claudeInlineDialog(rows)
  if (inline) return {
    kind: requested || REQUEST.test(squash(inline.join(''))) ? 'request' : 'dialog',
    view: JSON.stringify(inline),
  }
  if (questionTakesInput(agent, screen)) return { kind: 'dialog', view: requested ? JSON.stringify(rows) : questionView(agent, screen) }
  if (composer(agent, screen)) return
  // Its old messages can look like a list or an approval.
  if (isViewer(agent, rows)) return { kind: 'other', view: JSON.stringify(rows.map(row => row.trimEnd())), quit: true }
  // Judge the dialog, not the transcript above it: from Claude's border or
  // the last two rules on, otherwise from the paragraphs near the end.
  const border = rows.map(row => /^▔{3}/.test(row.trim())).lastIndexOf(true)
  const rules = rows.map((row, i) => TOP_RULE.test(row.trim()) ? i : -1).filter(i => i >= 0)
  const start = border >= 0 ? border : rules.at(-2) ?? rules.at(-1) ?? 0
  const own = squash(rows.slice(start).join(''))
  const markers = rows.map((row, i) => /^\s*[›»❯>]/.test(row) ? i : -1).filter(i => i >= 0)
  const question = !!choice?.length || AGENT_QUESTION.test(own.slice(-200))
  const kind = !question && (requested || REQUEST.test(own)) ? 'request'
    : question || border >= 0 || liveMenu(rows, markers.at(-1)) ? 'dialog' : 'other'
  // The transcript above a dialog can go on changing. The choice cannot.
  const shown = kind === 'other' ? rows : rows.slice(start)
  return { kind, view: JSON.stringify(shown.map(row => row.trimEnd())) }
}

/** Recognise an open CLI menu. The caller also has to prove from the pane's
 * state that the menu cannot belong to a running turn. */
export function remoteMenu(agent: string, screen: Pick<RemoteScreen, 'rows' | 'choice' | 'rowWidth' | 'wrapped'>): RemoteMenu | undefined {
  const { choice } = screen
  const all = screen.rows
  if ((agent !== 'claude-code' && agent !== 'codex') || choice?.length || reviewing(agent, all) || isViewer(agent, all)) return
  if (questionTakesInput(agent, screen) || (agent === 'codex' && codexAnswerPrompt(all))) return
  if (agent === 'claude-code') {
    // Login has its own masked, one-use input. Never offer the plain menu
    // editor there, even after an idle prompt or once the code is echoed.
    if (claudeInlineDialog(all)) return
    const loginTail = squash(all.slice(all.map(row => RULE.test(row.trim())).lastIndexOf(true) + 1).join(''))
    if (loginTail.includes('pastecodehereifprompted>') && loginTail.endsWith('esctocancel')) return
    const frame = claudeFrame({ rows: all, cursor: -1, rowWidth: screen.rowWidth })
    if (frame && retryComposer(screen, frame)) return
  }
  const selected = all.map(row => /^\s*[›»❯>]/.test(row)).lastIndexOf(true)
  const above = (test: (row: string) => boolean, from: number) => {
    for (let i = from; i >= 0; i--) if (test(all[i].trim())) return i
    return -1
  }
  const end = selected < 0 ? all.length - 1 : selected
  // Claude draws its menus below a border of its own, or a plain rule.
  // Codex draws them right below the transcript, which may quote anything:
  // take the paragraph with the highlight and the title paragraph above it.
  let start = above(row => /^▔{3}/.test(row), end) + 1
  let request = start
  if (agent === 'codex') {
    const list = above(row => !row, end) + 1
    const first = above(row => /^[›»❯>]?\s*1\.\s/.test(row), end)
    start = list
    // A row before item 1 is the title already.
    if (first <= list) {
      while (start > 0 && !all[start - 1].trim()) start--
      while (start > 0 && all[start - 1].trim()) start--
    }
    request = start
  } else if (!start) {
    const rule = above(row => RULE.test(row), end)
    start = rule + 1
    // A form can have a rule inside. Its request may be in the part above.
    request = above(row => RULE.test(row), rule - 1) + 1
  }
  const rows = all.slice(start)
  if (!liveMenu(rows, selected < 0 ? undefined : selected - start)) return
  if (REQUEST.test(all.slice(request).join('').toLowerCase().replace(/\s/g, ''))) return
  // The title states what the choices are about.
  const heading = rows.filter(row => row.trim()).slice(0, 2)
  const label = selected < 0 ? '' : all[selected].trim().slice(1).trim()
  return {
    view: JSON.stringify(rows.map(row => row.trimEnd())),
    confirm: DECISION.test(label) || SENSITIVE.test([...heading, label].join('\n')),
  }
}

/** Model and effort as the CLI's own status line shows them right now. */
export function screenModel(agent: string, rows: readonly string[], rowWidth?: RemoteScreen['rowWidth']): { name: string; effort?: string } | undefined {
  const frame = agent === 'claude-code' ? claudeFrame({ rows, cursor: -1, rowWidth }) : undefined
  const rules = frame ? [frame.start - 1, frame.end + 1]
    : rows.flatMap((row, i) => RULE.test(row.trim()) ? [i] : [])
  const [top, rule] = rules.slice(-2)
  // Without a composer the text below a rule belongs to something else.
  if (rule === undefined || !/^\s*[❯›]/.test(rows[top + 1])) return
  for (const row of rows.slice(rule + 1)) {
    const match = agent === 'codex' ? CODEX_MODEL.exec(row.trim().split(/\s+·\s+/)[0])
      : agent === 'claude-code' ? CLAUDE_MODEL.exec(row.trim()) : undefined
    if (match) return { name: match[1], effort: match[2]?.toLowerCase().replace('default', '') || undefined }
  }
}
