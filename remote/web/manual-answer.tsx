import { useLayoutEffect, useState } from 'react'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, X } from 'lucide-react'
import type { Pane, Response } from '../../src/remote/protocol'
import { useDialog } from './dialog'
import { ChoiceBlock, useLiveScreen, type ReadScreen } from './live-screen'
import './manual-answer.css'

const keys = [
  ['escape', 'Esc'], ['up', 'Up', ArrowUp], ['tab', 'Tab'], ['space', 'Space'],
  ['left', 'Left', ArrowLeft], ['down', 'Down', ArrowDown], ['right', 'Right', ArrowRight], ['enter', 'Enter'],
] as const
type Key = typeof keys[number][0]
const warnings = {
  enter: 'Enter can grant permission or send a draft already on the PC.',
  escape: 'Esc may dismiss the prompt or interrupt the agent.',
  tab: 'Tab can change the selection or queue a draft.',
  space: 'Space may select an option or edit the PC draft.',
}
type Choice = { key: keyof typeof warnings; name: string; view: string }

type Props = {
  trigger: HTMLButtonElement
  read: ReadScreen
  pane: Pane
  press: (key: Key, view: string, confirmed?: true) => Promise<Response | undefined>
  close: () => void
}

/** Separate from menu detection and from the chat composer. Read the actual
 * pane even if Live output is paused on scrollback or Chat shows a draft. */
export function ManualAnswer({ trigger, read, pane, press, close }: Props) {
  const dialog = useDialog(trigger, 'h2')
  const [choice, ask] = useState<Choice>()
  const [pending, setPending] = useState(false)
  const [error, fail] = useState('')
  const [changed, setChanged] = useState(false)
  // The PC verifies the exact screen on every key. A slow phone can wait
  // longer for a read without extending the lifetime of a displayed choice.
  const preview = useLiveScreen(read, { paused: pending, maxReadMs: 10000 })
  const { text, view, waiting } = preview
  const disabled = pending || !preview.ready || !view
  useLayoutEffect(() => {
    function hide() {
      if (document.hidden) close()
    }
    document.addEventListener('visibilitychange', hide)
    return () => document.removeEventListener('visibilitychange', hide)
  }, [close])

  // Never transfer consent to a new view, even if a later read restores it.
  useLayoutEffect(() => {
    if (choice && choice.view !== view) {
      ask(undefined)
      // Avoid replacing a confirmation under the user's finger with an arrow.
      setChanged(true)
    }
  }, [choice, view])

  async function send(key: Key) {
    if (disabled || !view || document.hidden || !preview.current()) return
    if (key in warnings && (choice?.key !== key || choice.view !== view)) return
    ask(undefined)
    fail('')
    setPending(true)
    const reply = await press(key, view, choice ? true : undefined).catch(() => undefined)
    if (!reply || reply.error) fail(reply?.error || 'Check the screen before trying again.')
    // Resume with a new read after every key, including refusals. Never
    // resubmit a key when delivery is uncertain.
    setPending(false)
  }

  return (
    <dialog ref={dialog} className="remote-dialog manual-answer" aria-labelledby="answer-title"
      onCancel={close} onClose={close}>
      <div className="answer-heading">
        <h2 tabIndex={-1} id="answer-title">Answer prompt</h2>
        <bdi>{pane.name}</bdi>
        <button aria-label="Close answer controls" onClick={close}><X size={20} aria-hidden="true" /></button>
      </div>
      <ChoiceBlock label="Screen of this pane" waiting={waiting || pending}
        text={text ?? 'Reading the screen…'} />
      <small aria-live="polite">
        {pending ? 'Sending key…' : text === '' ? 'No current screen available. Retrying…'
          : text && !view ? pane.menu?.review ? 'Use Page down in Live output to return to the prompt.'
            : 'Keys unavailable. Check the agent or update the desktop.'
          : changed ? <span role="alert">Screen changed. Review it and choose a key again.</span>
          : error ? <span role="alert">{error}</span>
          : choice ? <strong>{warnings[choice.key]}</strong>
          : 'Keys go directly to the live pane. Check the prompt before answering.'}
      </small>
      {changed ? (
        <button onClick={() => setChanged(false)}>Back to keys</button>
      ) : choice ? (
        <div className="answer-confirm">
          {/* Keep confirmation away from the original key, especially Enter. */}
          <button className="confirm-danger" disabled={disabled || choice.view !== view}
            onClick={() => send(choice.key)}>Send {choice.name}</button>
          <button onClick={() => ask(undefined)}>Cancel</button>
        </div>
      ) : (
        <div className="answer-keys">
          {keys.map(([key, name, Icon]) => (
            <button key={key} aria-label={name} disabled={disabled} className={key === 'enter' ? 'primary' : undefined}
              onClick={() => {
                if (!view || !preview.current()) return
                if (key === 'escape' || key === 'tab' || key === 'space' || key === 'enter') {
                  fail('')
                  ask({ key, name, view })
                } else void send(key)
              }}>
              {Icon ? <Icon size={20} aria-hidden="true" /> : name}
            </button>
          ))}
        </div>
      )}
    </dialog>
  )
}
