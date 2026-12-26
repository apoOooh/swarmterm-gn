// Shown while the desktop has not accepted the sessions that ran before
// sign-in. Plain DOM outside the React root: that root is inert or not mounted.

import type { TakeoverFailure } from './boot-failure'

export type Choice = 'retry' | 'anyway' | 'close'
export type Reason = TakeoverFailure | 'stalled'

const texts: Record<Reason, string> = {
  lease: 'The background worker has not handed over yet. Your sessions keep running.',
  worker: 'The state of the background worker could not be read.',
  host: 'The terminal host of the sessions that started before sign-in could not be checked.',
  list: 'The list of running sessions could not be read.',
  storage: 'Your saved workspaces could not be read.',
  missing: 'A session that started before sign-in is not in the list of running sessions.',
  generation: 'A session that started before sign-in was replaced or is listed twice.',
  workspace: 'A session that started before sign-in does not belong to exactly one saved workspace.',
  owner: 'A session that started before sign-in differs from its saved pane in agent, account or folder.',
  unexpected: 'The takeover failed for an unknown reason.',
  stalled: 'Opening the sessions that started before sign-in takes longer than expected.',
}
const labels: Record<Choice, string> = { retry: 'Try again', anyway: 'Start anyway', close: 'Close' }
const choicesFor = (reason: Reason): Choice[] =>
  reason === 'lease' ? ['retry', 'close'] : reason === 'stalled' ? ['anyway', 'close'] : ['retry', 'anyway', 'close']

function openCard(role: string, title: string, text: string) {
  const box = document.createElement('div')
  box.setAttribute('role', role)
  box.setAttribute('aria-labelledby', 'boot-recovery-title')
  box.setAttribute('aria-describedby', 'boot-recovery-text')
  box.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;' +
    'background:rgba(9,9,11,.85);color:#e0e0e0;font:13px/1.6 system-ui,sans-serif'
  const card = document.createElement('div')
  card.style.cssText = 'max-width:480px;padding:24px;background:#1e1e1e;border:1px solid #3c3c3c;border-radius:6px'
  const add = (tag: string, text: string, id = '') => {
    const el = document.createElement(tag)
    el.id = id
    el.textContent = text
    card.appendChild(el)
    return el
  }
  add('div', title, 'boot-recovery-title').style.cssText = 'font-size:16px;font-weight:600'
  add('p', text, 'boot-recovery-text')
  box.appendChild(card)
  document.body.appendChild(box)
  return { add, close: () => box.remove() }
}

/** Nothing to decide yet: the worker may need a moment to end its work. */
export function showProgress() {
  return openCard('status', 'Taking over your sessions',
    'Swarmterm is taking over the sessions that ran before sign-in. They keep running.').close
}

/** One dialog. Its buttons stay usable until the returned function removes it. */
export function showRecovery(reason: Reason, choose: (choice: Choice) => Promise<void>) {
  const choices = choicesFor(reason)
  let text = texts[reason]
  if (choices.includes('anyway')) {
    text += ' Start anyway closes sessions that cannot be reached or that belong to no saved workspace. You can resume them afterwards.'
  }
  text += ' Close gives control back to the background worker.'
  if (reason !== 'lease' && reason !== 'unexpected') text += ' Without a choice, Swarmterm closes by itself after about two minutes.'
  const { add, close } = openCard('alertdialog', 'Swarmterm could not take over yet', text)
  add('p', 'Code: ' + reason)
  const error = add('p', '')
  error.setAttribute('role', 'alert')
  error.style.color = '#f48771'
  const buttons = choices.map(choice => {
    const button = add('button', labels[choice]) as HTMLButtonElement
    button.type = 'button'
    button.style.cssText = 'margin-right:8px;padding:6px 14px;background:#0e639c;color:#fff;border:0;border-radius:3px;font:inherit'
    button.onclick = async () => {
      buttons.forEach(b => { b.disabled = true })
      error.textContent = ''
      try { await choose(choice) } catch { error.textContent = labels[choice] + ' failed. Please try again.' }
      buttons.forEach(b => { b.disabled = false })
    }
    return button
  })
  buttons[0].focus()
  return close
}
