import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useConfirmation } from './confirmation'
import { installed } from './display'
import { unsaved } from './unsaved'
import { dismissUpdate, served, useUpdate } from './update'

/** Reloads on a tap only, and asks first if that would lose something. */
export function ReloadButton({ label }: { label: string }) {
  const confirmation = useConfirmation<never>()
  const [problem, warn] = useState('')
  const busy = useRef(false)
  async function reload(trigger: HTMLButtonElement) {
    if (busy.current) return
    busy.current = true
    warn('')
    try {
      // Without a connection a reload leaves an app window on an error page.
      await served()
    } catch {
      warn('Cannot reach SwarmTerm. Check your connection.')
      return
    } finally {
      busy.current = false
    }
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
    <button onClick={e => void reload(e.currentTarget)}>{label}</button>
    {confirmation.dialog && createPortal(confirmation.dialog, document.body)}
  </>
}

export function UpdateNotice() {
  if (useUpdate() !== 'ready') return null
  return (
    <div role="status" className="resume-status">
      <span>Update ready</span>
      <ReloadButton label="Reload" />
      <button aria-label="Dismiss update notice" onClick={dismissUpdate}>×</button>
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
