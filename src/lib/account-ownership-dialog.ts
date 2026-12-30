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
 * Pure: reads the screen text and says which key comes next. Anything but
 * exactly these three options in this order (a reworded or numbered menu,
 * a different dialog) answers null, and the user answers it themselves.
 */

export const OWNERSHIP_TITLE = 'This session belongs to another account'

const OPTIONS = [/^Exit Claude Code$/, /^Change login$/, /^Copy to .+ and continue$/] as const
const TARGET = 2
const SELECTED = /^[❯>]\s+/

export interface OwnershipDialog {
  /** Option the CLI's cursor is on (0 Exit, 1 Change login, 2 Copy). */
  selected: number
}

export interface TransferDialog extends OwnershipDialog {
  /** Compared in memory only. Never log the account or organization. */
  target: string
}

export function readOwnershipDialog(screen: string): TransferDialog | null {
  const rows = screen.split('\n').map((r) => r.trim())
  const title = rows.lastIndexOf(OWNERSHIP_TITLE)
  if (title === -1) return null
  const footer = rows.findIndex((r, i) => i > title && r === 'enter to confirm · esc to exit')
  if (footer === -1 || rows.slice(footer + 1).some(Boolean)) return null
  // Options start after the "Logged in as" row; a long "Copy to" label wraps
  // onto the next row, so join every row that does not start a new option.
  const logged = rows.findIndex((r, i) => i > title && i < footer && r.startsWith('Logged in as '))
  if (logged === -1) return null
  const options: { text: string; selected: boolean }[] = []
  for (const raw of rows.slice(logged + 1, footer)) {
    if (raw === '') continue
    const selected = SELECTED.test(raw)
    const text = raw.replace(SELECTED, '')
    const starts = OPTIONS.some((re, n) => (n === TARGET ? text.startsWith('Copy to ') : re.test(text)))
    if (starts || options.length === 0) options.push({ text, selected })
    else if (selected) return null
    else options[options.length - 1].text += ` ${text}`
  }
  if (options.length !== OPTIONS.length) return null
  if (!options.every((o, n) => OPTIONS[n].test(o.text))) return null
  const selected = options.findIndex((o) => o.selected)
  if (selected === -1 || options.filter((o) => o.selected).length !== 1) return null
  const target = rows[logged].slice('Logged in as '.length).trim()
  if (!target || options[TARGET].text !== `Copy to ${target} and continue`) return null
  return { selected, target }
}

export const KEY_DOWN = '\x1b[B'
export const KEY_ENTER = '\r'

/** The next key toward "Copy to … and continue"; null when the cursor sits
 *  below it (never seen; no guessing which way the menu wraps). */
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

export function readShareConsent(screen: string): TransferDialog | null {
  const rows = screen.split('\n').map((r) => r.trim())
  let title = -1
  for (let i = rows.length - 1; i >= 0 && title === -1; i--) if (rows[i].startsWith('Copy this session to ')) title = i
  if (title === -1) return null
  const frame = rows.slice(title).filter(Boolean)
  if (frame.pop() !== 'enter to confirm · esc to cancel' || frame.length < 4) return null
  const options = frame.splice(-2).map((r) => ({ selected: SELECTED.test(r), text: r.replace(SELECTED, '') }))
  if (!options.every((o, n) => CONSENT_OPTIONS[n].test(o.text))) return null
  if (options.filter((o) => o.selected).length !== 1) return null
  const heading = frame.join(' ')
  const suffix = `? ${SHARE_WARNING}`
  if (!heading.endsWith(suffix)) return null
  const target = heading.slice('Copy this session to '.length, -suffix.length)
  return target ? { selected: options.findIndex((o) => o.selected), target } : null
}

export const KEY_UP = '\x1b[A'

/** Up to "Continue" (the first option), then Enter. */
export function shareConsentKey(d: OwnershipDialog): string {
  return d.selected === 0 ? KEY_ENTER : KEY_UP
}
