import { noteAutomationInput, useTerminalTypingStore } from '@/store/terminal-typing-store'
import { random } from './channel'
import { legacyCommit } from './questions'
import { manualSelection, getRemoteQuestions, getRemoteInput, getRemoteScreen, getTerminalDraftInfo, getTerminalStatus } from '@/lib/terminal-registry'
import { writeTerminalChecked } from '@/tauri/terminal'
import { openMenu, liveOutput } from './cli'
import { hidden, sleep } from './clock'
import { checkAlive, claim, requireDrawn, within, type PaneTarget } from './delivery'
import { stopDelivery } from './delivery-error'
import { checkHeldKey, keyBytes } from './menu-rules'
import { validLoginCode, MAX_MENU_TEXT, NAVIGATION, type CliMenu, type Request, type Response } from './protocol'

function input({ key, text, menu }: Request) {
  if ((key === undefined) === (text === undefined)) stopDelivery('menu')
  if (key !== undefined) return keyBytes(key)
  if (menu === 'manual') return validLoginCode(text) ? text : stopDelivery('menu')
  // One printable line. Nothing that a terminal could read as a control.
  if (typeof text !== 'string' || !text || text.length > MAX_MENU_TEXT ||
      /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text)) stopDelivery('menu')
  return text
}

// Separate one-use capabilities for explicit manual control. Never mint one
// from scrollback, an inventory push or a normal live output subscription.
const manualViews = new Map<string, { token: string; snapshot: string }>()
export function clearManualViews() {
  manualViews.clear()
}

export function manualOutput(tid: string, generation: string) {
  const live = liveOutput(tid)
  const screen = getRemoteScreen(tid)
  if (!screen || screen.held?.review || !live.output.trim() || getTerminalStatus(tid).kind !== 'running') {
    manualViews.delete(tid)
    return live
  }
  const snapshot = JSON.stringify([generation, screen.codeEntry, live.output, manualSelection(tid),
    useTerminalTypingStore.getState().inputRev[tid], getRemoteQuestions(tid), screen.requestedAt,
    screen.held?.view, screen.menu?.view])
  let entry = manualViews.get(tid)
  if (entry?.snapshot !== snapshot) {
    // Limit retention of viewport text from panes the phone has left.
    if (manualViews.size >= 8) manualViews.clear()
    manualViews.set(tid, entry = { token: random(), snapshot })
  }
  return { ...live, manualView: entry.token, ...(screen.codeEntry ? { codeEntry: true as const } : {}) }
}

/** Presses one key. Screens that hold the pane follow `checkHeldKey`, the CLI's
 * own menus the rules below. Only a separate live manual preview can issue keys
 * on unknown screens. */
export async function pressMenuKey(q: Request, { tid, spawn, generation, guard }: PaneTarget): Promise<Response> {
  const data = input(q)
  const manual = q.menu === 'manual'
  const login = manual && q.text !== undefined
  if (login) {
    if (q.confirmed !== true || q.agent !== 'claude-code') stopDelivery('consent')
  } else if (manual) {
    if (!q.key || !['up', 'down', 'left', 'right', 'enter', 'escape', 'tab', 'space'].includes(q.key)) stopDelivery('request')
    if (!['up', 'down', 'left', 'right'].includes(q.key) && q.confirmed !== true) stopDelivery('consent')
  }
  const moves = q.key !== undefined && NAVIGATION.includes(q.key)
  function check() {
    guard()
    const info = getTerminalDraftInfo(tid)
    if (getTerminalStatus(tid).kind !== 'running' || !info) stopDelivery('inactive')
    if (info.composing) stopDelivery('composing')
    if (manual) {
      const current = manualOutput(tid, generation)
      if (!q.view || !('manualView' in current) || q.view !== current.manualView) stopDelivery('view')
      if (login && !current.codeEntry) stopDelivery('request')
      return { view: q.view }
    }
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
    // Let an authorized phone operator take over before async checks can
    // race the next automatic key. Keep the menu's own view token intact.
    noteAutomationInput(tid, 'phone-menu')
    await checkAlive(tid)
    await requireDrawn(tid)
    const before = check().view
    try {
      manualViews.delete(tid)
      const quit = !manual && q.key === 'escape' && getRemoteScreen(tid)?.held?.quit
      // A manual Enter can answer a form before the next Chat watch.
      if (q.key === 'enter') legacyCommit(tid, generation)()
      await writeTerminalChecked(tid, spawn, quit ? 'q' : data)
    } catch {
      stopDelivery('key')
    }
    // Answer with the redrawn menu so the next key needs no extra round.
    if (manual) {
      await sleep(hidden() ? 1000 : 120)
      try { guard() } catch { return { id: q.id } }
      try {
        await requireDrawn(tid)
        guard()
      } catch {
        // The key was written. Do not report a pre-write refusal if the pane changed.
        return { id: q.id }
      }
      return { id: q.id, generation, ...manualOutput(tid, generation) }
    }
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
