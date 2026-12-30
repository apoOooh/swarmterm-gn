import { useState } from 'react'
import { createPortal } from 'react-dom'
import { useConfirmation } from './confirmation'
import { installed } from './display'
import { unsaved } from './unsaved'
import { dismissUpdate, reachable, unreachable, useUpdate } from './update'

/** Reloads on a tap only, and asks first if that would lose something. */
export function ReloadButton({ label }: { label: string }) {
  const confirmation = useConfirmation<never>()
  const [problem, warn] = useState('')
  const [checking, check] = useState(false)
  async function reload(trigger: HTMLButtonElement) {
    if (checking) return
    check(true)
    warn('')
    const found = await reachable()
    check(false)
    if (!found) return warn(unreachable)
    if (!unsaved()) return location.reload()
    confirmation.ask({
      trigger, title: 'Discard and reload?', target: 'SwarmTerm Remote',
      detail: 'Reloading discards unsent drafts, selected files and unfinished steps in this window. ' +
        'The PC keeps your conversation history.',
      action: 'Discard and reload', accept: () => location.reload(),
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

/** Settings. The only reload control of a window without browser controls. */
export function ReloadCard() {
  const update = useUpdate() !== 'none'
  if (!update && !installed()) return null
  return (
    <div className="rs-card">
      <h3>App</h3>
      <p>{update ? 'An update is ready.' : 'Reload to get the latest version.'}</p>
      <ReloadButton label="Reload app" />
    </div>
  )
}
