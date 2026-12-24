import { stopDelivery } from './delivery-error'
import { MENU_KEYS, type CliMenu, type MenuKey, type Request } from './protocol'

// Pure rules for keys from the phone. The desktop and the pre-login worker
// share them, so a menu can never accept more in one of the two.

const bytes: Record<MenuKey, string> = {
  pageUp: '\x1b[5~', pageDown: '\x1b[6~',
  up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D',
  enter: '\r', escape: '\x1b', tab: '\t', space: ' ', backspace: '\x7f',
}

/** The only place that turns a name from the phone into terminal input. */
export function keyBytes(key: MenuKey) {
  return MENU_KEYS.includes(key) ? bytes[key] : stopDelivery('menu')
}

/** Dialogs and requests allow only selection movement and explicit confirmation.
 * Unknown screens take only a confirmed Esc here. Other keys need the separate
 * manual preview of the desktop (menu-key.ts). True: the rule is final
 * for this key. False: `menu` is the CLI's own and needs the wider rules. */
export function checkHeldKey(q: Request, menu: CliMenu) {
  if (q.key === 'pageUp' || q.key === 'pageDown') {
    if (!menu.pages) stopDelivery('request')
    if (q.view !== menu.view) stopDelivery('view')
    return true
  }
  if (menu.review) stopDelivery('request')
  if (!menu.held) return false
  // No exact view for Esc: a screen that keeps changing must stay closable.
  if (q.key !== 'escape') {
    if (menu.held === 'other' || !['up', 'down', 'enter'].includes(q.key ?? '')) stopDelivery('request')
    if (q.view !== menu.view) stopDelivery('view')
    if (q.key !== 'enter') return true
  }
  if (q.confirmed !== true) stopDelivery('consent')
  return true
}
