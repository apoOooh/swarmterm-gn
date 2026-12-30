import { useLayoutEffect, useRef, useState } from 'react'
import { CircleAlert, CircleHelp, Play } from 'lucide-react'
import { useDialog } from './dialog'
import { ChoiceBlock, useLiveScreen, type ReadScreen } from './live-screen'
import './confirmation.css'

type Details = {
  title: string
  target: string
  secondary?: string
  detail: string
  action: string
  dismiss?: string
  neutral?: boolean
  question?: string
  command?: string
  opensSession?: boolean
  screen?: ReadScreen
  pinnedView?: boolean
}

type Confirmation<T> = Details & {
  /** Without one, the request did not come from a button in the page. */
  trigger?: HTMLButtonElement
  stillValid?: (snapshot: T) => boolean
  invalidated?: () => void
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
    if (value === undefined) return cancel()
    if (pending.current?.stillValid?.(value) === false) {
      pending.current.invalidated?.()
      cancel()
    }
  }
  function ask(request: Confirmation<T>) {
    if (pending.current || request.trigger?.disabled || document.hidden) return
    if (request.stillValid && (snapshot.current === undefined || !request.stillValid(snapshot.current))) {
      request.invalidated?.()
      return
    }
    pending.current = request
    show(request)
  }
  function finish(approved: boolean) {
    if (!shown || shown !== pending.current) return
    cancel()
    const { trigger } = shown
    if (!approved || document.hidden) return
    if (trigger && (!trigger.isConnected || trigger.disabled)) return shown.invalidated?.()
    shown.accept()
  }
  return { ask, update, cancel, dialog: shown && <ConfirmationDialog {...shown} finish={finish} /> }
}

function ConfirmationDialog({ trigger, title, target, secondary, detail, action, dismiss, neutral,
  opensSession, screen, pinnedView, question, command, finish }: Details & {
  trigger?: HTMLButtonElement
  finish: (approved: boolean) => void
}) {
  const preview = useLiveScreen(screen, { pinnedView })
  const dialog = useDialog(trigger, 'button', trigger?.closest('.chat-panel') ? '.session-toggle' : undefined)
  const Icon = opensSession ? Play : neutral ? CircleHelp : CircleAlert
  // A press can straddle a failed read and its recovery. The button may
  // be enabled again at pointerup, but that press has lost its preview.
  const press = useRef<boolean>(undefined)
  useLayoutEffect(() => {
    if (press.current && !preview.ready) press.current = false
  }, [preview.ready])
  useLayoutEffect(() => {
    const dismiss = () => finish(false)
    function hide() {
      if (document.hidden) dismiss()
    }
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', dismiss)
    return () => {
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('pagehide', dismiss)
    }
  }, [finish])
  return (
    <dialog className="remote-dialog confirmation" ref={dialog} aria-labelledby="confirm-title"
      aria-describedby={(question || command ? 'confirm-choice ' : '') + 'confirm-target confirm-detail'}
      // React passes these on to a parent dialog, which would close as well.
      onCancel={(event) => { event.preventDefault(); event.stopPropagation(); finish(false) }}
      onClose={(event) => { event.stopPropagation(); finish(false) }}
      onClick={(event) => { if (event.target === event.currentTarget) finish(false) }}>
      <div className="confirm-content">
        <h2 id="confirm-title">
          <Icon aria-hidden="true" size={22} />
          {title}
        </h2>
        {question && <ChoiceBlock id="confirm-choice" text={question} />}
        {command && <pre id="confirm-choice" tabIndex={0}>{command}</pre>}
        {pinnedView ? <div className="confirm-screen">{preview.content}</div> : preview.content}
        <bdi id="confirm-target">{target}{secondary && <small>{secondary}</small>}</bdi>
        <p id="confirm-detail">{detail}</p>
      </div>
      <div className="confirm-actions">
        <button onClick={() => finish(false)}>{dismiss ?? 'Cancel'}</button>
        <button className={opensSession ? 'primary' : neutral ? undefined : 'confirm-danger'} disabled={!preview.ready}
          onPointerDown={() => { press.current = preview.current() }}
          onPointerCancel={() => { press.current = undefined }}
          onClick={event => {
            const interrupted = event.detail !== 0 && press.current === false
            press.current = undefined
            if (!interrupted && preview.current()) finish(true)
          }}>
          {action}
        </button>
      </div>
    </dialog>
  )
}
