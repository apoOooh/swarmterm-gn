import { useSyncExternalStore } from 'react'
import { appleBrowser, installed, onDisplayChange } from './display'

/** Chrome and Samsung Internet hand this over when they are ready to install the page. */
type InstallPrompt = Event & { prompt: () => Promise<unknown>; userChoice: Promise<{ outcome: string }> }

/**
 * `app`: this window is the app. `added`: installed from this tab. `adding`: the
 * user agreed, but the phone is still at it. `prompt`: one tap installs. The rest
 * needs the browser's menu.
 */
type State = 'app' | 'added' | 'adding' | 'prompt' | 'apple' | 'menu'

let prompt: InstallPrompt | undefined
let progress: 'added' | 'adding' | undefined
const listeners = new Set<() => void>()
const announce = () => listeners.forEach(listener => listener())

// The event can come before React renders, so nothing here waits for a component.
window.addEventListener('beforeinstallprompt', event => {
  // Never offer it unasked. The card has a button.
  event.preventDefault()
  prompt = event as InstallPrompt
  progress = undefined
  announce()
})
window.addEventListener('appinstalled', () => {
  prompt = undefined
  progress = 'added'
  announce()
})
onDisplayChange(announce)

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
const state = (): State => installed() ? 'app' : progress ?? (prompt ? 'prompt' : appleBrowser() ? 'apple' : 'menu')
export const useInstall = () => useSyncExternalStore(subscribe, state)

/** Call from a tap. The browser accepts each prompt once. */
export async function install() {
  const current = prompt
  prompt = undefined
  announce()
  try {
    await current?.prompt()
    // `appinstalled` can come first.
    if ((await current?.userChoice)?.outcome === 'accepted') progress ??= 'adding'
  } catch {
    // The menu steps remain.
  }
  announce()
}

const hintKey = 'swarmterm.install-hint.v1'
let hint = false
/** After a successful pairing. Only the first one in this browser shows the hint. */
export function offerInstall() {
  if (installed()) return
  try {
    if (localStorage.getItem(hintKey)) return
    localStorage.setItem(hintKey, '1')
  } catch {
    // Shown again after the next pairing.
  }
  hint = true
  announce()
}
export function dismissHint() {
  hint = false
  announce()
}
export const useHint = () => useSyncExternalStore(subscribe, () => hint)
