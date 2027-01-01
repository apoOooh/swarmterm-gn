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
  variant?: 'organization' | 'compact'
}

// readScreenText supplies rendered xterm rows. A footer is live only at the
// bottom of that screen, even if the TUI had to wrap the hints.
function dialogRows(screen: string, footer: string): string[] | null {
  const rows = screen.split('\n').map(r => r.trim()).filter(Boolean)
  let tail = rows.pop() ?? ''
  while (tail.length < footer.length && rows.length) tail = rows.pop() + ' ' + tail
  return tail === footer ? rows : null
}

// A row break can stand for a space or split a word. When the expected
// wording is known we can check either without ignoring literal spaces.
function matchesWrapped(text: string, expected: string): boolean {
  let i = 0
  for (let j = 0; j < text.length; j++) {
    if (text[j] === '\n') {
      if (expected[i] === ' ') i++
    } else if (text[j] !== expected[i++]) return false
  }
  return i === expected.length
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
  const possessive = text.slice(org + 2).match(/^(.+?)(['’])\n?s[ \n](.*)$/s)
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

// Check the fixed wording with soft wraps treated as spaces. Keep the
// original breaks in the destination so unwrapTarget can check the email.
function labelValue(rows: string[], prefix: string, suffix = ''): string | null {
  const text = rows.join('\n')
  const label = text.replaceAll('\n', ' ')
  if (!label.startsWith(prefix) || !label.endsWith(suffix)) return null
  return text.slice(prefix.length, text.length - suffix.length)
}

export function readOwnershipDialog(screen: string, expected?: string, hardWrap = false): TransferDialog | null {
  const rows = dialogRows(screen, 'enter to confirm · esc to exit')
  if (!rows) return null
  const start = rows.map(r => /^This session( |$)/.test(r)).lastIndexOf(true)
  if (start === -1) return null
  const details = rows.findIndex((r, i) => i > start && /^(Started as|Logged in as)( |$)/.test(r))
  if (details === -1) return null
  const title = rows.slice(start, details).join(' ')
  if (title !== OWNERSHIP_TITLE && title !== ORGANIZATION_TITLE) return null
  const logged = rows.findIndex((r, i) => i >= details && /^Logged in as( |$)/.test(r))
  const exit = rows.findIndex((r, i) => i > logged && r.replace(SELECTED, '') === 'Exit Claude Code')
  if (logged === -1 || exit === -1 || rows.slice(details, exit).some(r => SELECTED.test(r))) return null
  const login = rows.slice(logged, exit).join('\n').slice('Logged in as'.length).trim()
  if (!login) return null

  const menu = rows.slice(exit)
  const selected = menu.findIndex(r => SELECTED.test(r))
  if (selected === -1 || menu.filter(r => SELECTED.test(r)).length !== 1) return null
  menu[selected] = menu[selected].replace(SELECTED, '')
  if (menu[1] !== 'Change login') return null
  const permanent = menu.findIndex(r => r.startsWith('Continue,'))
  const copy = labelValue(menu.slice(TARGET, permanent < 0 ? undefined : permanent), 'Copy to ', ' and continue')
  if (!copy) return null
  // The two labels wrap at different columns. One may show the whole
  // organization word where the other breaks it.
  const joined = joinedTarget(login)
  const candidates = hardWrap ? [joined] : [expected, unwrapTarget(login), unwrapTarget(copy), joined]
  const target = candidates.find(t => t && matchesWrapped(login, t) && matchesWrapped(copy, t))
  if (!target) return null
  if (title === ORGANIZATION_TITLE) {
    // Claude Code 2.1.358 shows both sides of the permanent approval.
    // Require the same login throughout, even though we never choose it.
    const source = rows.slice(details, logged).join('\n').match(/^Started as\s+(.+)$/s)?.[1].replaceAll('\n', '')
    if (!source || !/^\S+@\S+$/.test(source) || !target.startsWith(source + ' (') || permanent <= TARGET) return null
    const move = labelValue(menu.slice(permanent), "Continue, and don't ask again for ")?.match(/^(.+?)[ \n]→[ \n](.+)$/s)
    if (!move || move[1].replaceAll('\n', '') !== source || !matchesWrapped(move[2], target)) return null
  } else {
    if (permanent !== -1) return null
    if (details !== logged && !/^Started as +another account$/.test(rows.slice(details, logged).join(' '))) return null
  }
  if (selected > TARGET && selected !== permanent) return null
  const dialog: TransferDialog = { selected: selected === permanent ? 3 : selected, target }
  if (title === ORGANIZATION_TITLE) dialog.variant = 'organization'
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

const SHARE_WARNING = "Continuing this conversation in a new account shares its history, including the files that Claude read, with that account. Its organization's admins may be able to read it."

export function readShareConsent(screen: string, expected?: string): TransferDialog | null {
  const rows = dialogRows(screen, 'enter to confirm · esc to cancel')
  if (!rows) return null
  let title = -1
  for (let i = rows.length - 1; i >= 0 && title === -1; i--) if (/^Copy this( |$)/.test(rows[i])) title = i
  if (title === -1) return null
  const frame = rows.slice(title)
  if (frame.length < 3) return null
  const options = frame.splice(-2).map((r) => ({ selected: SELECTED.test(r), text: r.replace(SELECTED, '') }))
  if (!options.every((o, n) => CONSENT_OPTIONS[n].test(o.text))) return null
  if (options.filter((o) => o.selected).length !== 1) return null
  const label = labelValue(frame, 'Copy this session to ', `? ${SHARE_WARNING}`)
  if (!label) return null
  const target = expected && matchesWrapped(label, expected) ? expected : unwrapTarget(label)
  return { selected: options.findIndex((o) => o.selected), target }
}

export const KEY_UP = '\x1b[A'

/** Up to "Continue" (the first option), then Enter. */
export function shareConsentKey(d: OwnershipDialog): string {
  return d.selected === 0 ? KEY_ENTER : KEY_UP
}
