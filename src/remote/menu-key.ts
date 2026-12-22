import { getTerminalDraftInfo, getTerminalStatus } from '@/lib/terminal-registry'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import { isTerminalAgentAlive, writeTerminalChecked } from '@/tauri/terminal'
import { atPrompt, openMenu, screenText } from './cli'
import { hidden, sleep } from './clock'
import { requireDrawn, sending } from './delivery'
import { stopDelivery } from './delivery-error'
import { MAX_MENU_TEXT, MENU_KEYS, NAVIGATION, type CliMenu, type MenuKey, type Request, type Response } from './protocol'

// The only place that turns a name from the phone into terminal input.
const bytes: Record<MenuKey, string> = {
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

type Destination = { tid: string; spawn: string; generation: string; guard: () => void }

/** Write one key to a menu the CLI opened itself. Requests that an agent
 * raised are never such a menu (`openMenu`) and keep their own flow. */
export async function pressMenuKey(q: Request, { tid, spawn, generation, guard }: Destination): Promise<Response> {
  const data = input(q)
  const typing = useTerminalTypingStore.getState
  const moves = q.key !== undefined && NAVIGATION.includes(q.key)
  function check() {
    guard()
    const info = getTerminalDraftInfo(tid)
    if (getTerminalStatus(tid).kind !== 'running' || !info) stopDelivery('inactive')
    if (info.composing) stopDelivery('composing')
    if (typing().dirty[tid]) stopDelivery('draft')
    const menu = openMenu(tid, generation)
    if (!menu || !q.menu || q.menu !== menu.id) stopDelivery('menu')
    // A choice needs the exact screen it was made on, and separate consent
    // where the menu decides about permissions.
    if (!moves && (q.view !== menu.view || (menu.confirm && q.confirmed !== true))) stopDelivery('view')
    return menu
  }
  if (sending.has(tid)) stopDelivery('busy')
  sending.add(tid)
  try {
    check()
    if (!(await isTerminalAgentAlive(tid).catch(() => false))) stopDelivery('inactive')
    await requireDrawn(tid)
    const before = check().view
    try {
      await writeTerminalChecked(tid, spawn, data)
    } catch {
      stopDelivery('key')
    }
    // Answer with the redrawn menu so the next key needs no extra round.
    let menu: CliMenu | undefined
    // A hidden window draws terminal output only about once a second.
    const reads = hidden() ? 30 : 8
    for (let i = 0; i < reads; i++) {
      await sleep(60)
      try {
        guard()
      } catch {
        // The key worked and opened another session. The inventory follows.
        return { id: q.id }
      }
      menu = openMenu(tid, generation)
      if (menu ? menu.view !== before : atPrompt(tid)) break
    }
    return { id: q.id, generation, output: screenText(tid), menu }
  } finally {
    sending.delete(tid)
  }
}
