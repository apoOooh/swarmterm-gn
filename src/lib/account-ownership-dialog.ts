/**
 * SWA-110: Claude Code (2.1.3xx) records the account a session was started
 * with (`accountUuid`/`organizationUuid` in the transcript) and, when it is
 * resumed under another login, stops with
 *
 *   This session belongs to another account
 *   ❯ Exit Claude Code / Change login / Copy to <account> and continue
 *
 * After a subscription switch the user already chose to carry the
 * conversation over, so the switch answers "Copy to … and continue" once,
 * in the generation it just started. Rewriting the transcript's account
 * record instead would defeat the CLI's own check — never do that.
 *
 * The same login in a different organization can also offer a fourth,
 * permanent choice. Only the third, one-time copy is ever confirmed.
 */

export const OWNERSHIP_TITLE = 'This session belongs to another account'

const ORGANIZATION_TITLE = 'This session belongs to another organization'
const TARGET = 2
const SELECTED = /^[❯>]\s+/

export interface OwnershipDialog {
  /** 0 Exit, 1 Change login, 2 Copy, 3 permanent approval (never chosen). */
  selected: number
}

export interface TransferDialog extends OwnershipDialog {
  /** Compared in memory only. Never log the account or organization. */
  target: string
  /** A resize can change wrapping, never the menu variant. */
  variant?: 'organization' | 'compact' | 'account-warning'
}

// readScreenText supplies rendered xterm rows. A footer is live only at the
// bottom of that screen, even if the TUI had to wrap the hints.
function dialogRows(screen: string, footer: string): string[] | null {
  const rows = screen.trimEnd().split(/\r?\n/).map(r => r.trimStart()).filter(Boolean)
  let tail = rows.pop() ?? ''
  while (!matchesWrapped(tail, footer)) {
    if (tail.length >= 2 * footer.length || !rows.length) return null
    tail = joinRows([rows.pop()!, tail])
  }
  return rows
}

// A literal space before a row break already supplies the separator.
// In particular "foo ⏎bar" must never turn into "foobar" in a login.
function joinRows(rows: string[]): string {
  return rows.join('\n').replace(/ \n/g, ' ')
}

// A row break can stand for a space or split a word. When the expected
// wording is known we can check either without ignoring literal spaces.
function wrappedBoundary(text: string, expected: string, fromEnd = false): number {
  let used = 0
  for (let i = 0; i < expected.length;) {
    const actual = text[fromEnd ? text.length - 1 - used : used]
    const wanted = expected[fromEnd ? expected.length - 1 - i : i]
    if (actual === wanted || (actual === '\n' && wanted === ' ')) i++
    else if (actual !== '\n') return -1
    used++
  }
  return fromEnd ? text.length - used : used
}

function matchesWrapped(text: string, expected: string): boolean {
  return wrappedBoundary(text, expected) === text.length
}

// Claude wraps each label independently. Only the email can be joined
// mid-word without guessing: the native recipient check forbids spaces in
// it. Preserve spaces between organization words and never strip a typed
// space from the middle of a login.
function unwrapTarget(text: string): string {
  const org = text.search(/[ \n]\(/)
  if (org === -1) return text.replaceAll('\n', text.includes('@') ? '' : ' ')
  const email = text.slice(0, org).replaceAll('\n', '')
  // A personal organization's name can repeat the long email. Only
  // reconstruct that word when it equals the login character for character.
  const possessive = text.slice(org + 2).match(/^(.+?)\n?(['’])\n?s[ \n](.*)$/s)
  if (possessive && matchesWrapped(possessive[1], email)) {
    return `${email} (${email}${possessive[2]}s ${possessive[3].replaceAll('\n', ' ')}`
  }
  return email + text.slice(org).replaceAll('\n', ' ')
}

// If two independently drawn labels both break the same long word, a
// second spelling may be possible. It must pass the same native identity
// check before the first key. Never remove an actual space.
function joinedTarget(text: string): string | undefined {
  const org = text.search(/[ \n]\(/)
  if (org === -1) return undefined
  const name = text.slice(org + 2)
  if (!name.includes('\n') || name.includes(' ')) return undefined
  return text.slice(0, org).replaceAll('\n', '') + ' (' + name.replaceAll('\n', '')
}

// Match inward from both ends so a hard wrap in the fixed wording cannot
// shift the boundaries of the recipient. Keep any literal spaces intact.
function labelValue(rows: string[], prefix: string, suffix = ''): string | null {
  const text = joinRows(rows).trimEnd()
  const start = wrappedBoundary(text, prefix)
  const end = wrappedBoundary(text, suffix, true)
  if (start < 0 || end <= start) return null
  return text.slice(start, end).replace(/^\n|\n$/g, '')
}

export function readOwnershipDialog(screen: string, expected?: string, hardWrap = false): TransferDialog | null {
  const rows = dialogRows(screen, 'enter to confirm · esc to exit')
  if (!rows) return null
  const start = rows.map(r => /^This session( |$)/.test(r)).lastIndexOf(true)
  if (start === -1) return null
  const details = rows.findIndex((r, i) => i > start && /^(Started as|Logged in as)( |$)/.test(r))
  if (details === -1) return null
  const title = joinRows(rows.slice(start, details)).trimEnd()
  const organization = matchesWrapped(title, ORGANIZATION_TITLE)
  if (!organization && !matchesWrapped(title, OWNERSHIP_TITLE)) return null
  const logged = rows.findIndex((r, i) => i >= details && /^Logged in as( |$)/.test(r))
  const exit = rows.findIndex((r, i) => i > logged && r.replace(SELECTED, '').trimEnd() === 'Exit Claude Code')
  if (logged === -1 || exit === -1 || rows.slice(details, exit).some(r => SELECTED.test(r))) return null
  const login = joinRows(rows.slice(logged, exit)).slice('Logged in as'.length).trim()
  if (!login) return null

  const menu = rows.slice(exit)
  const selected = menu.findIndex(r => SELECTED.test(r))
  if (selected === -1 || menu.filter(r => SELECTED.test(r)).length !== 1) return null
  menu[selected] = menu[selected].replace(SELECTED, '')
  if (menu[1]?.trimEnd() !== 'Change login') return null
  const permanent = menu.findIndex(r => r.startsWith('Continue,'))
  const copy = labelValue(menu.slice(TARGET, permanent < 0 ? undefined : permanent), 'Copy to ', ' and continue')
  if (!copy) return null
  // The two labels wrap at different columns. One may show the whole
  // organization word where the other breaks it.
  const joined = joinedTarget(login)
  const candidates = hardWrap ? [joined] : [expected, unwrapTarget(login), unwrapTarget(copy), joined]
  const target = candidates.find(t => t && matchesWrapped(login, t) && matchesWrapped(copy, t))
  if (!target) return null
  const sourceLabel = joinRows(rows.slice(details, logged)).trimEnd().match(/^Started as[ \n]+(.+)$/s)?.[1]
  if (organization) {
    // Claude Code 2.1.358 shows both sides of the permanent approval.
    // Require the same login throughout, even though we never choose it.
    const source = sourceLabel?.replaceAll('\n', '')
    if (!source || !/^\S+@\S+$/.test(source) || !target.startsWith(source + ' (') || permanent <= TARGET) return null
    const move = labelValue(menu.slice(permanent), "Continue, and don't ask again for ")?.match(/^(.+?)[ \n]→[ \n](.+)$/s)
    if (!move || move[1].replaceAll('\n', '') !== source || !matchesWrapped(move[2], target)) return null
  } else {
    if (permanent !== -1) return null
    if (details !== logged && !matchesWrapped(sourceLabel ?? '', 'another account')) return null
  }
  if (selected > TARGET && selected !== permanent) return null
  const dialog: TransferDialog = { selected: selected === permanent ? 3 : selected, target }
  if (organization) dialog.variant = 'organization'
  else if (details === logged) dialog.variant = 'compact'
  return dialog
}

export const KEY_DOWN = '\x1b[B'
export const KEY_ENTER = '\r'

/** Never wrap around from the permanent option to reach "Copy". */
export function ownershipKey(d: OwnershipDialog): string | null {
  if (d.selected === TARGET) return KEY_ENTER
  return d.selected < TARGET ? KEY_DOWN : null
}

/**
 * The second step after "Copy to … and continue" when the new account is in
 * another organization:
 *
 *   Copy this session to <account> (<org>)?
 *   Continuing this conversation in a new account shares its history, …
 *     Continue
 *   ❯ Go Back
 *   enter to confirm · esc to cancel
 *
 * Swarmterm confirms it too (user decision 2026-12-10, docs/decisions.md):
 * the history and the files Claude read go to that organization, whose
 * admins may read them. Same exactness rule: anything else answers null.
 */
const CONSENT_OPTIONS = [/^Continue$/, /^Go Back$/] as const

const SHARE_WARNING = 'Continuing this conversation in a new account shares its history, including the files that Claude read, with that account.'
const ADMIN_WARNING = SHARE_WARNING + " Its organization's admins may be able to read it."
const SHARE_TITLE = 'Copy this session to '
const SHARE_FOOTER = 'enter to confirm · esc to cancel'

/** A completed but unfamiliar warning must not be mistaken for an absent one. */
export function hasSharePrompt(screen: string): boolean {
  const rows = dialogRows(screen, SHARE_FOOTER)
  return !!rows?.some(row => /^Copy this( |$)/.test(row))
}

export function readShareConsent(screen: string, expected?: string): TransferDialog | null {
  const rows = dialogRows(screen, SHARE_FOOTER)
  if (!rows) return null
  let title = -1
  for (let i = rows.length - 1; i >= 0 && title === -1; i--) if (/^Copy this( |$)/.test(rows[i])) title = i
  if (title === -1) return null
  const frame = rows.slice(title)
  if (frame.length < 3) return null
  const options = frame.splice(-2).map((r) => ({ selected: SELECTED.test(r), text: r.replace(SELECTED, '').trimEnd() }))
  if (!options.every((o, n) => CONSENT_OPTIONS[n].test(o.text))) return null
  if (options.filter((o) => o.selected).length !== 1) return null
  const full = labelValue(frame, SHARE_TITLE, `? ${ADMIN_WARNING}`)
  const label = full ?? labelValue(frame, SHARE_TITLE, `? ${SHARE_WARNING}`)
  if (!label) return null
  const target = expected && matchesWrapped(label, expected) ? expected : unwrapTarget(label)
  const selected = options.findIndex(o => o.selected)
  if (full) return { selected, target }
  // Claude 2.1.358 also shows an account-only warning for a bare login.
  // Every key still requires the native login plus both pinned UUIDs.
  if (!/^[^\s()@]+@[^\s()@]+$/.test(target)) return null
  return { selected, target, variant: 'account-warning' }
}

export const KEY_UP = '\x1b[A'

/** Up to "Continue" (the first option), then Enter. */
export function shareConsentKey(d: OwnershipDialog): string {
  return d.selected === 0 ? KEY_ENTER : KEY_UP
}
