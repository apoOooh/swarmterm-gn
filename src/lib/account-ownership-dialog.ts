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

export function readOwnershipDialog(screen: string): OwnershipDialog | null {
  const rows = screen.split('\n').map((r) => r.trim())
  const title = rows.lastIndexOf(OWNERSHIP_TITLE)
  if (title === -1) return null
  const footer = rows.findIndex((r, i) => i > title && r.startsWith('enter to confirm'))
  if (footer === -1) return null
  // Options start after the "Logged in as" row; a long "Copy to" label wraps
  // onto the next row, so join every row that does not start a new option.
  const logged = rows.findIndex((r, i) => i > title && i < footer && r.startsWith('Logged in as'))
  if (logged === -1) return null
  const options: { text: string; selected: boolean }[] = []
  for (const raw of rows.slice(logged + 1, footer)) {
    if (raw === '') continue
    const selected = SELECTED.test(raw)
    const text = raw.replace(SELECTED, '')
    const starts = OPTIONS.some((re, n) => (n === TARGET ? text.startsWith('Copy to ') : re.test(text)))
    if (starts || options.length === 0) options.push({ text, selected })
    else options[options.length - 1].text += ` ${text}`
  }
  if (options.length !== OPTIONS.length) return null
  if (!options.every((o, n) => OPTIONS[n].test(o.text))) return null
  const selected = options.findIndex((o) => o.selected)
  if (selected === -1 || options.filter((o) => o.selected).length !== 1) return null
  return { selected }
}

export const KEY_DOWN = '\x1b[B'
export const KEY_ENTER = '\r'

/** The next key toward "Copy to … and continue"; null when the cursor sits
 *  below it (never seen; no guessing which way the menu wraps). */
export function ownershipKey(d: OwnershipDialog): string | null {
  if (d.selected === TARGET) return KEY_ENTER
  return d.selected < TARGET ? KEY_DOWN : null
}
