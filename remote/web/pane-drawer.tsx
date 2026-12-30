import { SettingsButton } from './settings'
import { useEffect, useRef, useState } from 'react'
import { MessageSquarePlus, PanelLeft, PanelsTopLeft, X } from 'lucide-react'
import { useDialog } from './dialog'
import { type DirectoryProps, useDirectoryView, WorkspaceList } from './directory'
import { Tasks } from './tasks'
import './pane-drawer.css'

// Keep the outer edge free for system Back. Only a deliberate horizontal
// gesture in the chat or on the handle opens the switcher.
export function swipe(panel: HTMLElement, open: () => void, close?: () => void) {
  let start: { x: number; y: number; reply?: HTMLButtonElement | null; row?: HTMLElement; pulling?: boolean; armed?: boolean; snapped?: boolean } | undefined
  function begin(e: TouchEvent) {
    cancel()
    if (e.touches.length !== 1 || !(e.target instanceof Element) || document.querySelector('dialog[open]')) return
    const { clientX: x, clientY: y } = e.touches[0]
    const left = x - panel.getBoundingClientRect().left
    if (!e.target.closest('.pane-handle')) {
      const thread = e.target.closest(close ? '.thread, .workspace-rail .workspace-directory' : '.thread')
      if (left < 18 || (close && x > window.innerWidth - 18) || !thread || e.target.closest('input,textarea,select,video,[contenteditable]')) return
      // Preserve horizontal scrolling in code, tables and media strips.
      for (let el: Element | null = e.target; el && el !== thread; el = el.parentElement) {
        if (el.scrollWidth > el.clientWidth && /auto|scroll/.test(getComputedStyle(el).overflowX)) return
      }
    }
    const row = e.target.closest('button,a,[role=button],audio') ? undefined :
      e.target.closest<HTMLElement>('.assistant[data-message]') ?? undefined
    start = { x, y, row, reply: row?.querySelector<HTMLButtonElement>(':scope > small .reply-to') }
  }
  function cancel() {
    if (start?.pulling && start.row) {
      start.row.classList.remove('reply-pulling', 'reply-armed')
      start.row.style.removeProperty('--pull')
      start.row.style.removeProperty('--pull-y')
    }
    start = undefined
  }
  function move(e: TouchEvent) {
    if (e.touches.length !== 1) return cancel()
    if (!start?.reply || !start.row) return
    const { row, x, y } = start
    const distance = x - e.touches[0].clientX
    const dy = Math.abs(y - e.touches[0].clientY)
    if (dy > 10 && dy * 2 >= Math.abs(distance) || window.getSelection()?.toString()) return cancel()
    if (!start.pulling) {
      if (distance < -10) { start.reply = null; return }
      if (distance < 8 || distance <= dy * 2) return
      start.pulling = true
      const rect = row.getBoundingClientRect()
      row.style.setProperty('--pull-y', Math.max(20, Math.min(rect.height - 20, y - rect.top)) + 'px')
      row.classList.add('reply-pulling')
    }
    start.armed = distance >= 68
    row.style.setProperty('--pull', -Math.max(0, Math.min(distance, 68)) * .82 + 'px')
    row.classList.toggle('reply-armed', start.armed)
    if (start.armed && !start.snapped) {
      start.snapped = true
      navigator.vibrate?.(10)
    }
  }
  function end(e: TouchEvent) {
    const from = start
    cancel()
    if (!from || e.touches.length || e.changedTouches.length !== 1) return
    const dx = e.changedTouches[0].clientX - from.x
    const dy = Math.abs(e.changedTouches[0].clientY - from.y)
    if (Math.abs(dx) < 48 || Math.abs(dx) <= 2 * dy || window.getSelection()?.toString()) return
    if (from.pulling || (dx < 0 && from.reply)) {
      if (from.armed && dx <= -68 && from.reply && panel.contains(from.reply) && !document.querySelector('dialog[open]')) from.reply.click()
      return
    }
    if (dx > 0) open()
    else close?.()
  }
  panel.addEventListener('touchstart', begin, { passive: true })
  panel.addEventListener('touchmove', move, { passive: true })
  panel.addEventListener('touchend', end, { passive: true })
  panel.addEventListener('touchcancel', cancel)
  return () => {
    cancel()
    panel.removeEventListener('touchmove', move)
    panel.removeEventListener('touchstart', begin)
    panel.removeEventListener('touchend', end)
    panel.removeEventListener('touchcancel', cancel)
  }
}

export function PaneDrawer(props: DirectoryProps) {
  const button = useRef<HTMLButtonElement>(null)
  const [trigger, show] = useState<HTMLButtonElement>()
  useEffect(() => {
    const handle = button.current
    const panel = handle?.closest<HTMLElement>('.chat-panel')
    if (!panel || !handle || props.busy || trigger) return
    return swipe(panel, () => show(handle))
  }, [props.busy, trigger])
  return <>
    <button ref={button} className="pane-handle" aria-label="Switch panes" title="Switch panes"
      aria-haspopup="dialog" aria-expanded={!!trigger} disabled={props.busy} onClick={e => show(e.currentTarget)}>
      <PanelLeft size={21} aria-hidden="true" />
    </button>
    {trigger && <Switcher {...props} trigger={trigger} close={() => show(undefined)} />}
  </>
}

function Switcher({ trigger, close, ...props }: DirectoryProps & { trigger: HTMLButtonElement; close: () => void }) {
  const dialog = useDialog(trigger, 'h2')
  const view = useDirectoryView(props.rows.some(w =>
    w.saved && w.panes.some(p => w.id + '/' + p.id === props.current)))
  // The drawer unmounts before creation. Restore focus to its persistent trigger.
  const create: DirectoryProps['create'] = intent => {
    close()
    props.create({ ...intent, trigger, fromChat: true })
  }
  return (
    <dialog ref={dialog} className="remote-dialog pane-drawer" aria-label="Switch panes"
      onCancel={e => { if (e.target === e.currentTarget) close() }}
      onClick={e => { if (e.target === e.currentTarget && e.clientX >= e.currentTarget.getBoundingClientRect().right) close() }}>
      <div className="drawer-heading">
        <h2 tabIndex={-1}>Switch panes</h2>
        <SettingsButton icon />
        {props.tasks?.available && <Tasks {...props.tasks} />}
        <button aria-label="Close pane switcher" onClick={close}><X size={20} aria-hidden="true" /></button>
      </div>
      <div className="directory-panel workspace-rail">
        <WorkspaceList {...props} switchOnly view={view} create={create} act={request => { close(); props.act(request, trigger) }} navigate={target => {
          close()
          if (target !== props.current) props.navigate(target)
        }} />
        <div className="create-bar">
          <button title="All workspaces" aria-label="All workspaces" disabled={props.busy}
            onClick={() => { close(); props.allWorkspaces?.() }}>
            <PanelsTopLeft aria-hidden="true" size={19} />
          </button>
          <button className="primary" aria-haspopup="dialog" disabled={props.busy || !props.rows.some(row => !row.saved)}
            onClick={() => create({ op: 'session.create', trigger })}>
            <MessageSquarePlus aria-hidden="true" size={19} /> New session
          </button>
        </div>
      </div>
    </dialog>
  )
}
