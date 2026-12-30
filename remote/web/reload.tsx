import { useState } from 'react'
import { createPortal } from 'react-dom'
import { useConfirmation } from './confirmation'
import { reloadView } from './return'
import { unsaved } from './unsaved'
import { dismissUpdate, unreachable, useReachable, useUpdate } from './update'

const openDialogs = () => [...document.querySelectorAll('dialog[open]')]

/** Reloads on a tap only, and asks first if that would lose something. */
export function ReloadButton({ label }: { label: string }) {
  const confirmation = useConfirmation<never>()
  const [problem, warn] = useState('')
  const { checking, reachable } = useReachable()
  async function reload(trigger: HTMLButtonElement) {
    if (checking) return
    warn('')
    const before = openDialogs()
    if (!await reachable()) return warn(unreachable)
    // Not every dialog marks its work as unsaved. One opened during the check may hold some.
    if (!unsaved() && openDialogs().every(dialog => before.includes(dialog))) return reloadView()
    confirmation.ask({
      trigger, title: 'Discard and reload?', target: 'SwarmTerm Remote',
      detail: 'Reloading discards unsent drafts, selected files and unfinished steps in this window. ' +
        'The PC keeps your conversation history.',
      action: 'Discard and reload', accept: () => reloadView(),
    })
  }
  return <>
    {problem && <span role="alert">{problem}</span>}
    <button onClick={e => void reload(e.currentTarget)}>{checking ? 'Checking…' : label}</button>
    {confirmation.dialog && createPortal(confirmation.dialog, document.body)}
  </>
}

export function UpdateNotice() {
  const ready = useUpdate() === 'ready'
  // The empty region stays, so screen readers announce what appears in it.
  return (
    <div role="status" className="update-status">
      {ready && <div className="update-notice">
        <span>Update ready</span>
        <ReloadButton label="Reload" />
        <button aria-label="Dismiss update notice" onClick={dismissUpdate}>×</button>
      </div>}
    </div>
  )
}
