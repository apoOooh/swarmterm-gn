import { getRemoteInput, getRemoteScreen, getTerminalDraftInfo, getTerminalStatus } from '@/lib/terminal-registry'
import { writeTerminalChecked } from '@/tauri/terminal'
import { openMenu, liveOutput } from './cli'
import { hidden, sleep } from './clock'
import { checkAlive, claim, requireDrawn, within, type PaneTarget } from './delivery'
import { stopDelivery } from './delivery-error'
import { checkHeldKey, keyBytes } from './menu-rules'
import { MAX_MENU_TEXT, NAVIGATION, type CliMenu, type Request, type Response } from './protocol'

function input({ key, text }: Request) {
  if ((key === undefined) === (text === undefined)) stopDelivery('menu')
  if (key !== undefined) return keyBytes(key)
  // One printable line. Nothing that a terminal could read as a control.
  if (typeof text !== 'string' || !text || text.length > MAX_MENU_TEXT ||
      /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text)) stopDelivery('menu')
  return text
}

/** Presses one key in an open menu. Screens that hold the pane follow
 * `checkHeldKey`, the CLI's own menus the rules below. */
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
    if (checkHeldKey(q, menu)) return menu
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
    return { id: q.id, generation, ...liveOutput(tid), menu }
  } finally {
    release()
  }
}
