import { useLayoutEffect, useRef, useState } from 'react'
import { CircleAlert, Play } from 'lucide-react'
import { useDialog } from './dialog'
import { useLiveScreen, type ReadScreen } from './live-screen'
import './confirmation.css'

type Details = {
  title: string
  target: string
  detail: string
  action: string
  opensSession?: boolean
  screen?: ReadScreen
}

type Confirmation<T> = Details & {
  trigger: HTMLButtonElement
  stillValid?: (snapshot: T) => boolean
  accept: () => void
}

// Consent belongs to the original click, including its exact request. Check
// each incoming snapshot before React can batch two changes into one render.
export function useConfirmation<T>() {
  const snapshot = useRef<T>(undefined)
  const pending = useRef<Confirmation<T>>(undefined)
  const [shown, show] = useState<Confirmation<T>>()

  function cancel() {
    pending.current = undefined
    show(undefined)
  }
  function update(value?: T) {
    snapshot.current = value
    if (value === undefined || pending.current?.stillValid?.(value) === false) cancel()
  }
  function ask(request: Confirmation<T>) {
    if (pending.current || request.trigger.disabled) return
    if (request.stillValid && (snapshot.current === undefined || !request.stillValid(snapshot.current))) return
    pending.current = request
    show(request)
  }
  function finish(approved: boolean) {
    if (!shown || shown !== pending.current) return
    cancel()
    if (approved && shown.trigger.isConnected && !shown.trigger.disabled) shown.accept()
  }
  return { ask, update, cancel, dialog: shown && <ConfirmationDialog {...shown} finish={finish} /> }
}

function ConfirmationDialog({ trigger, title, target, detail, action, opensSession, screen, finish }: Details & {
  trigger: HTMLButtonElement
  finish: (approved: boolean) => void
}) {
  const preview = useLiveScreen(screen)
  const dialog = useDialog(trigger, 'button')
  const Icon = opensSession ? Play : CircleAlert
  useLayoutEffect(() => {
    function hide() {
      if (document.hidden) finish(false)
    }
    document.addEventListener('visibilitychange', hide)
    return () => document.removeEventListener('visibilitychange', hide)
  }, [finish])
  return (
    <dialog className="remote-dialog confirmation" ref={dialog} aria-labelledby="confirm-title"
      aria-describedby="confirm-target confirm-detail"
      onCancel={(event) => { event.preventDefault(); finish(false) }}
      onClose={() => finish(false)}
      onClick={(event) => { if (event.target === event.currentTarget) finish(false) }}>
      <div className="confirm-content">
        <h2 id="confirm-title">
          <Icon aria-hidden="true" size={22} />
          {title}
        </h2>
        <bdi id="confirm-target">{target}</bdi>
        <p id="confirm-detail">{detail}</p>
        {preview.content}
      </div>
      <div className="confirm-actions">
        <button onClick={() => finish(false)}>Cancel</button>
        <button className={opensSession ? 'primary' : 'confirm-danger'} disabled={!preview.ready}
          onClick={() => { if (preview.current()) finish(true) }}>
          {action}
        </button>
      </div>
    </dialog>
  )
}
