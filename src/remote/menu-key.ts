import { getRemoteInput, getRemoteScreen, getTerminalDraftInfo, getTerminalStatus } from '@/lib/terminal-registry'
import { writeTerminalChecked } from '@/tauri/terminal'
import { openMenu, screenText } from './cli'
import { hidden, sleep } from './clock'
import { checkAlive, claim, requireDrawn, within, type PaneTarget } from './delivery'
import { stopDelivery } from './delivery-error'
import { MAX_MENU_TEXT, MENU_KEYS, NAVIGATION, type CliMenu, type MenuKey, type Request, type Response } from './protocol'

// The only place that turns a name from the phone into terminal input.
const bytes: Record<MenuKey, string> = {
  pageUp: '\x1b[5~', pageDown: '\x1b[6~',
  up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D',
  enter: '\r', escape: '\x1b', tab: '\t', space: ' ', backspace: '\x7f',
}

function input({ key, text }: Request) {
  if ((key === undefined) === (text === undefined)) stopDelivery('menu')
  if (key !== undefined) return MENU_KEYS.includes(key) ? bytes[key] : stopDelivery('menu')
  // One printable line. Nothing that a terminal could read as a control.
  if (typeof text !== 'string' || !text || text.length > MAX_MENU_TEXT ||
      /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text)) stopDelivery('menu')
  return text
}

/** Dialogs and requests allow only selection movement and explicit confirmation.
 * Unknown screens still take only a confirmed Esc. */
export async function pressMenuKey(q: Request, { tid, spawn, generation, guard }: PaneTarget): Promise<Response> {
  const data = input(q)
  const moves = q.key !== undefined && NAVIGATION.includes(q.key)
  function check() {
    guard()
    const info = getTerminalDraftInfo(tid)
    if (getTerminalStatus(tid).kind !== 'running' || !info) stopDelivery('inactive')
    if (info.composing) stopDelivery('composing')
    const menu = openMenu(tid, generation)
    if (!menu || !q.menu || q.menu !== menu.id) stopDelivery('menu')
    if (q.key === 'pageUp' || q.key === 'pageDown') {
      if (!menu.pages) stopDelivery('request')
      if (q.view !== menu.view) stopDelivery('view')
      return menu
    }
    if (menu.review) stopDelivery('request')
    // No exact view for Esc: a screen that keeps changing must stay closable.
    if (menu.held) {
      if (q.key !== 'escape') {
        if (menu.held === 'other' || !['up', 'down', 'enter'].includes(q.key ?? '')) stopDelivery('request')
        if (q.view !== menu.view) stopDelivery('view')
        if (q.key !== 'enter') return menu
      }
      if (q.confirmed !== true) stopDelivery('consent')
      return menu
    }
    // A choice needs the exact screen it was made on, and separate consent
    // where the menu decides about permissions.
    if (!moves && (q.view !== menu.view || (menu.confirm && q.confirmed !== true))) stopDelivery('view')
    return menu
  }
  const release = claim(tid)
  try {
    check()
    await checkAlive(tid)
    await requireDrawn(tid)
    const before = check().view
    try {
      const quit = q.key === 'escape' && getRemoteScreen(tid)?.held?.quit
      await writeTerminalChecked(tid, spawn, quit ? 'q' : data)
    } catch {
      stopDelivery('key')
    }
    // Answer with the redrawn menu so the next key needs no extra round.
    let menu: CliMenu | undefined
    // A hidden window draws terminal output only about once a second.
    const drawing = within(hidden() ? 2500 : 480)
    do {
      await sleep(60)
      try {
        guard()
      } catch {
        // The key worked and opened another session. The inventory follows.
        return { id: q.id }
      }
      menu = openMenu(tid, generation)
      if (menu ? menu.view !== before : getRemoteInput(tid)?.composer) break
    } while (drawing())
    return { id: q.id, generation, output: screenText(tid), menu }
  } finally {
    release()
  }
}
