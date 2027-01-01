import type { DetectionInput, Region } from '@/lib/agent-state/types'

/**
 * Region extractors over a detection snapshot — a TS port of herdr's region
 * semantics (Apache-2.0, src/detect/manifest.rs:1255-1499 and the Codex
 * prompt-marker helpers at :1357-1422; see THIRD-PARTY-NOTICES.md). Regions
 * slice the snapshot narrowly so rules can anchor to stable TUI chrome
 * instead of scanning the whole screen — herdr's core false-positive defence.
 */

const isBlank = (line: string): boolean => line.trim() === ''

/** Suffix starting at the Nth-from-last non-empty line — intervening blank
 *  lines are INCLUDED (this is "cut above here", not "take N lines"). */
export function bottomNonEmptyLines(content: string, n: number): string {
  const lines = content.split('\n')
  let seen = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!isBlank(lines[i])) {
      seen++
      if (seen === n) return lines.slice(i).join('\n')
    }
  }
  return seen === 0 ? '' : content
}

/** Prefix ending at the Nth non-empty line from the top. */
export function topNonEmptyLines(content: string, n: number): string {
  const lines = content.split('\n')
  let seen = 0
  for (let i = 0; i < lines.length; i++) {
    if (!isBlank(lines[i])) {
      seen++
      if (seen === n) return lines.slice(0, i + 1).join('\n')
    }
  }
  return seen === 0 ? '' : content
}

/** A horizontal rule is a trimmed line whose leading run of `─` is ≥1 and
 *  either fills the line, or is ≥3 when a label follows (`─── Label`). */
export function isHorizontalRule(line: string): boolean {
  const t = line.trim()
  let run = 0
  while (run < t.length && t[run] === '─') run++
  if (run === 0) return false
  return run === t.length || run >= 3
}

/** Claude scrolls a draft that is taller than its field. The rule on that side
 *  then says how many rows are out of view, and the `❯` row can be one of them. */
// A named session prints its title in this same upper rule.
export const MORE_ABOVE = /^─{3,} ↑ [\d.,]+k? more (?:─+|─* \S.* ─+)$/
export const MORE_BELOW = /^─{3,} ↓ [\d.,]+k? more ─+$/

// In narrow panes a session title can displace even the leading rule.
// Only pair this shape with a real prompt and its closing rule.
export const SHORT_CLAUDE_TITLE = /^─{0,2} \S.* ─+$/

export function shortClaudeTitle(rows: readonly string[], top: number, lower: string, width?: (row: number) => number) {
  const title = rows[top].trimEnd()
  return /^─{3,}$/.test(lower) && SHORT_CLAUDE_TITLE.test(title) && /^❯(?:\s|$)/.test(rows[top + 1]) &&
    (width?.(top) ?? title.length) === lower.length
}

// Claude sometimes leaves a complete message field, including the draft,
// *below* a question. Only the options immediately touching that field via
// their controls can own the keys. Older choices in the transcript cannot.
const INLINE_KEYS = /^enterto(?:confirm|select)(?:·(?:(?:tab\/)?arrowkeys|arrows|↑\/?↓)tonavigate)?·esctocancel$/i
export const DECISION = /^(?:\d+\.\s+)?(?:yes|no|allow|deny|not now|don['’]t (?:ask|show) again)\b/i
export function claudeInlineDialog(rows: readonly string[]): string[] | undefined {
  let top = rows.length - 2
  while (top > 0 && !((isHorizontalRule(rows[top]) || SHORT_CLAUDE_TITLE.test(rows[top].trimEnd())) &&
    (MORE_ABOVE.test(rows[top].trim()) || /^\s*[❯!](?:\s|$)/.test(rows[top + 1])))) top--
  if (top < 3) return
  let at = top - 1
  let keys = rows[at].replace(/\s/g, '')
  if (!INLINE_KEYS.test(keys)) keys = rows[--at].replace(/\s/g, '') + keys
  if (!INLINE_KEYS.test(keys)) return

  // The dialog has an inset or a spacer above the controls. A transcript
  // can contain a compact, left-aligned copy of a previous confirmation.
  const spaced = !rows[at - 1].trim()
  if (spaced) at--
  let selected = false
  let expected: number | undefined
  while (at > 0) {
    const row = rows[at - 1].trim()
    const label = row.replace(/^❯\s*/, '')
    const number = /^(\d+)\.\s+\S/.exec(label)
    if (!number && !DECISION.test(label)) break
    if (label !== row) {
      if (selected || (!spaced && rows[at - 1].startsWith('❯'))) return
      selected = true
    }
    if (number) {
      if (expected !== undefined && Number(number[1]) !== expected) return
      expected = Number(number[1]) - 1
    }
    at--
  }
  if (!selected) return
  // Include the heading in the consent check, excluding ticking meters
  // below the draft. A new question may have exactly the same choices.
  if (at && !rows[at - 1].trim()) at--
  while (at && rows[at - 1].trim() && !isHorizontalRule(rows[at - 1])) at--
  return rows.slice(at, top)
}

// Claude may include a date across midnight. Match the same reset twice,
// even when the clock or the optional credits hint wraps onto another row.
const retryTime = /^(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)(?:0?[1-9]|[12]\d|3[01]),)?(?:(?:0?[1-9]|1[012])(?::[0-5]\d)?[ap]m|(?:[01]?\d|2[0-3]):[0-5]\d)$/
const retryBanner = /^⚠\uFE0F?usagelimitreached·limitresets([a-z0-9,:]{3,16})continuingautomaticallyat\1·esctocancel(?:·\/usage-creditstocontinuenow)?/u

// Esc cancels the retry timer. Consume only complete status segments.
// Never ignore a trailing dialog.
const retryStatus = [
  /^(?:5h|7d)(?:--|[█░]{1,32}\d{1,3}%(?:(?:now|(?:\d+[dhm]){1,2})(?:left)?)?)$/,
  /^(?:opus|sonnet|haiku|fable)\d+(?:\.\d+)?(?:\(\d+[km](?:context)?\))?(?:low|medium|high|xhigh|max|auto)?(?:[█░]{1,32}|ctx)(?:—|\d+(?:\.\d+)?[km]?\/\d+(?:\.\d+)?[km]?(?:\d{1,3}%)?)(?:\(\$\d+\.\d\d\))?$/,
  /^cache(?:\d{1,3}%)?\((?:cold|warm(?:now|(?:\d+[dhm]){1,2})(?:left)?)\)$/,
  /^agents(?:loading\.{3}|\d+(?:\(\d+total(?:,\d+(?:\.\d+)?[km]?,\$\d+\.\d\d)?\))?)$/,
  /^agents\d+\(≈\d+(?:\.\d+)?[km]?,≈\$\d+\.\d\d\)$/,
  /^(?:in|out|tools)[█░]{1,32}\d+(?:\.\d+)?[km]?$/,
  /^■(?:cached|written|input|output|thinking|text|tools)\d{1,3}%$/,
  /^mcp[✓✗…]$/,
  /^\0$/,
  /^(?:⏵⏵(?:automode|acceptedits|bypasspermissions)|⏸(?:manual|plan)mode)on(?:\(shift\+tabtocycle\))?(?:·\?forshortcuts)?(?:·←(?:for|\d+)agents?|·[1-9]\d*(?:backgroundtasks?|shells?)(?:·←[1-9]\d*agents?)?·↓tomanage)?$/,
  // A narrow pane cuts a long row off. What is left holds numbers only.
  /^(?:opus|sonnet|haiku|fable)\d+(?:\.\d+)?(?:\(\d+[km](?:context)?\))?(?:low|medium|high|xhigh|max|auto)?(?:[█░]{1,32}|ctx)[\d.km/%($]*…$/,
  /^agents\d+\((?:≈?\d+(?:\.\d+)?[km]?)?(?:t(?:o(?:t(?:a(?:l)?)?)?)?)?[\d.km,$≈]*…$/,
]

const compact = (s: string) => s.replace(/[\s\u2800]/gu, '').toLowerCase()
const helperName = /^\s*○\s+[\w.-]{1,64}(?=\s|$)/
const helperMeter = /^(?:opus|sonnet|haiku|fable)\d+(?:\.\d+)?(?:low|medium|high|xhigh|max|auto)?[█░]{1,32}\d+(?:\.\d+)?[km]?\/\d+(?:\.\d+)?[km]?\|(?:completed|running|failed)(?:\d+h(?:\d+m)?|\d+m(?:\d+s)?|\d+s)$/

// A helper can show one hanging description. Keep the line boundary:
// joining free text to the next row could swallow a new prompt or shortcut.
function helperDescription(line: string): boolean {
  const text = line.trimEnd()
  return /^ {4,}[a-z][\w./-]*(?: +[\w][\w./-]*){1,24}$/i.test(text) &&
    !/\b(?:press|enter|esc|escape|tab|ctrl|shift|space|arrows?|keys?|navigate|interrupt|exit|dismiss|back|save)\b/i.test(text) &&
    !/\b(?:confirm|cancel|allow|approve|decline|deny|yes|no|select|choose|submit|accept|trust|proceed|continue|permission|answer|question|options?|waiting|input)\b/i.test(text)
}

function retryHelpers(rows: readonly string[]): boolean {
  if (!rows.length) return false
  for (let i = 0; i < rows.length;) {
    const name = helperName.exec(rows[i])
    if (!name) return false
    const start = i++
    while (i < rows.length && !helperName.test(rows[i])) i++
    const block = rows.slice(start, i)
    if (block.some(line => !line.trim())) return false
    const meter = () => helperMeter.test(compact(block.join('').slice(name[0].length)))
    if (meter()) continue
    if (block.length < 2 || !helperDescription(block.pop()!) || !meter()) return false
  }
  return true
}

export function claudeRetryFooter(rows: readonly string[], wrapped?: (row: number) => boolean): boolean {
  if (!rows.some(row => row.includes('⚠'))) return false
  // Xterm wraps even inside a word. Only a physical continuation can
  // extend a description. Ink's explicit breaks remain separate rows.
  const lines: string[] = []
  rows.forEach((row, i) => {
    if (i && wrapped?.(i)) lines[lines.length - 1] += row
    else lines.push(row)
  })
  while (lines.length && !compact(lines.at(-1)!)) lines.pop()
  const main = lines.findIndex(line => /^\s*●\s+main\s*$/.test(line))
  const statusLines = main === -1 ? lines : lines.slice(0, main)
  // Swarmterm packs the branch on a single row. Verify its boundaries
  // before removing whitespace so a branch can never absorb a new control.
  // Only a verified segment gets the private marker, never a bare ⎇.
  if (rows.some(row => row.includes('\0'))) return false
  const footer = compact(statusLines.map(row => row.replace(/(^|\|)\s*⎇\s+[\w./-]+…?\s*(?=\||$)/g, '$1\0')).join(''))
  const banner = retryBanner.exec(footer)
  if (!banner || !retryTime.test(banner[1])) return false
  // Reassemble wrapped rows first. Wide layouts use pipes, while narrow
  // layouts put the same status segments directly after one another.
  const status = footer.slice(banner[0].length)
  if (main !== -1 && (!/·←[1-9]\d*agents?(?:·↓tomanage)?$/.test(status) ||
      !retryHelpers(lines.slice(main + 1)))) return false
  if (!status) return true
  const boundary = /\|?(?=(?:5h|7d)(?:[█░]|--)|opus|sonnet|haiku|fable|cache(?=[\d(])|agents(?=\d|loading)|mcp|(?:in|out|tools)[█░]|■|\0|⏵⏵|⏸)/
  return status.split(boundary).every(part => retryStatus.some(pattern => pattern.test(part)))
}

// The prompt marker can be above the viewport. Only the last closed
// composer can establish idle, never a scrolled box in older output.
function scrolledClaudePrompt(screen: string): string {
  const lines = screen.split('\n')
  const rules = lines.map((row, i) => isHorizontalRule(row) ? i : -1).filter(i => i >= 0)
  const top = rules.at(-2)
  const bottom = rules.at(-1)
  if (top === undefined || bottom === undefined || bottom <= top + 1 ||
      !MORE_ABOVE.test(lines[top].trim()) || !/^─{3,}$/.test(lines[bottom].trim())) return ''
  if (lines.slice(top + 1, bottom).some(row => row.trim() && (!row.startsWith('  ') || /^\s*[❯›]/.test(row)))) return ''
  const footer = lines.slice(bottom + 1)
  if (!claudeRetryFooter(footer) && /enterto(?:select|confirm)|esctocancel|arrowkeys|↑\/↓tonavigate/i.test(footer.join('').replace(/\s/g, ''))) return ''
  return lines[top].trim()
}

export function afterLastHorizontalRule(content: string): string {
  const lines = content.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    if (isHorizontalRule(lines[i])) return lines.slice(i + 1).join('\n')
  }
  return content
}

/** The 2nd horizontal rule from the bottom is the prompt box's top border;
 *  the body is what sits strictly between it and the rule below it. */
export function promptBoxBody(content: string): string {
  const lines = content.split('\n')
  const rules: number[] = []
  for (let i = lines.length - 1; i >= 0 && rules.length < 2; i--) {
    if (isHorizontalRule(lines[i])) rules.push(i)
    else if (rules.length === 1 && shortClaudeTitle(lines, i, lines[rules[0]].trim())) rules.push(i)
  }
  if (rules.length < 2) return ''
  const [bottom, top] = rules
  return lines.slice(top + 1, bottom).join('\n')
}

/** Match both Codex markers, including the inset prompt in a form. */
const isCodexPromptLine = (line: string): boolean => /^\s*[›»](?:\s|$)/.test(line)

export function afterLastPromptMarker(content: string): string {
  const lines = content.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    if (isCodexPromptLine(lines[i])) return lines.slice(i + 1).join('\n')
  }
  return content
}

export function resolveRegion(region: Region, input: DetectionInput): string {
  if (typeof region === 'object') {
    return 'bottomNonEmptyLines' in region
      ? bottomNonEmptyLines(input.screen, region.bottomNonEmptyLines)
      : topNonEmptyLines(input.screen, region.topNonEmptyLines)
  }
  switch (region) {
    case 'whole_recent':
      return input.screen
    case 'osc_title':
      return input.oscTitle
    case 'osc_progress':
      return input.oscProgress
    case 'after_last_horizontal_rule':
      return afterLastHorizontalRule(input.screen)
    case 'claude_scrolled_prompt':
      return scrolledClaudePrompt(input.screen)
    case 'claude_inline_dialog':
      return claudeInlineDialog(input.screen.split('\n'))?.join('\n') ?? ''
    case 'prompt_box_body':
      return promptBoxBody(input.screen)
    case 'after_last_prompt_marker':
      return afterLastPromptMarker(input.screen)
    // The terminal can split a shortcut even in the middle of a word.
    case 'claude_controls':
      return afterLastHorizontalRule(input.screen).replace(/\s/g, '')
    case 'codex_controls':
      return afterLastPromptMarker(input.screen).replace(/\s/g, '')
  }
}
