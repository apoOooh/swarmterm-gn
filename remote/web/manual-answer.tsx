import { useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, X } from 'lucide-react'
import { validLoginCode, type Pane, type Response } from '../../src/remote/protocol'
import { useDialog } from './dialog'
import { ChoiceBlock, useLiveScreen, type ReadScreen } from './live-screen'
import './manual-answer.css'

const keys = [
  ['escape', 'Esc'], ['up', 'Up', ArrowUp], ['tab', 'Tab'], ['space', 'Space'],
  ['left', 'Left', ArrowLeft], ['down', 'Down', ArrowDown], ['right', 'Right', ArrowRight], ['enter', 'Enter'],
] as const
type Key = typeof keys[number][0]
type Input = { key: Key } | { text: string }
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
  press: (input: Input, view: string, confirmed?: true) => Promise<Response | undefined>
  close: () => void
}

// Keep the code in this one password field, never in the chat draft, React
// state or a form. Each new view mounts a fresh field, even when the prompt
// text looks the same. Polls of an unchanged view must preserve typing.
function LoginCode({ disabled, paste }: { disabled: boolean; paste: (code: string) => void }) {
  const field = useRef<HTMLInputElement>(null)
  const [valid, setValid] = useState<boolean>()
  useLayoutEffect(() => {
    const input = field.current!
    function clear() {
      input.value = ''
      setValid(undefined)
    }
    window.addEventListener('blur', clear)
    window.addEventListener('pagehide', clear)
    return () => {
      input.value = ''
      window.removeEventListener('blur', clear)
      window.removeEventListener('pagehide', clear)
    }
  }, [])
  return (
    <div className="login-code">
      <input ref={field} type="password" aria-label="Claude login code" placeholder="Claude login code"
        autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false}
        aria-invalid={valid === false} aria-describedby="code-hint"
        onDrop={e => e.preventDefault()}
        onPaste={e => {
          // A single-line input silently strips newlines. Reject before
          // that conversion can turn a multiline paste into a different code.
          if (!validLoginCode(e.clipboardData.getData('text/plain'))) {
            e.preventDefault()
            e.currentTarget.value = ''
            setValid(false)
          }
        }}
        onChange={e => setValid(e.target.value ? validLoginCode(e.target.value) : undefined)} />
      <button type="button" className="primary" disabled={disabled || !valid} onClick={() => {
        const code = field.current?.value
        if (!disabled && validLoginCode(code)) paste(code)
      }}>Paste code</button>
      <small id="code-hint" aria-live="polite">
        {valid === false ? 'Use one login code without spaces or line breaks.'
          : 'Claude may display the code. Paste code types it without pressing Enter.'}
      </small>
    </div>
  )
}

/** Separate from menu detection and from the chat composer. Read the actual
 * pane even if Live output is paused on scrollback or Chat shows a draft. */
export function ManualAnswer({ trigger, read, pane, press, close }: Props) {
  const dialog = useDialog(trigger, 'h2')
  const [choice, ask] = useState<Choice>()
  const [pending, setPending] = useState<'key' | 'code'>()
  const [error, fail] = useState('')
  const [changed, setChanged] = useState(false)
  // The PC verifies the exact screen on every key. A slow phone can wait
  // longer for a read without extending the lifetime of a displayed choice.
  const preview = useLiveScreen(read, { paused: !!pending, maxReadMs: 10000 })
  const { text, view, waiting } = preview
  const disabled = !!pending || !preview.ready || !view
  const login = pane.agent === 'claude-code' && preview.codeEntry && !!view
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

  async function send(input: Input) {
    if (disabled || !view || document.hidden || !preview.current()) return
    const code = 'text' in input
    if (code && (!login || !validLoginCode(input.text))) return
    if (!code && input.key in warnings && (choice?.key !== input.key || choice.view !== view)) return
    ask(undefined)
    fail('')
    setPending(code ? 'code' : 'key')
    const reply = await press(input, view, code || choice ? true : undefined).catch(() => undefined)
    if (!reply || reply.error) fail(reply?.error || 'Check the screen before trying again.')
    // Resume with a new read after every key, including refusals. Never
    // resubmit a key when delivery is uncertain.
    setPending(undefined)
  }

  return (
    <dialog ref={dialog} className="remote-dialog manual-answer" aria-labelledby="answer-title"
      onCancel={close} onClose={close}>
      <div className="answer-heading">
        <h2 tabIndex={-1} id="answer-title">Answer prompt</h2>
        <bdi>{pane.name}</bdi>
        <button aria-label="Close answer controls" onClick={close}><X size={20} aria-hidden="true" /></button>
      </div>
      <ChoiceBlock label="Screen of this pane" waiting={waiting || !!pending}
        text={text ?? 'Reading the screen…'} />
      {login && !pending && !choice && !changed &&
        <LoginCode key={view} disabled={disabled} paste={text => void send({ text })} />}
      <small aria-live="polite">
        {pending ? pending === 'code' ? 'Pasting code…' : 'Sending key…' : text === '' ? 'No current screen available. Retrying…'
          : text && !view ? pane.menu?.review ? 'Use Page down in Live output to return to the prompt.'
            : 'Keys unavailable. Check the agent or update the desktop.'
          : changed ? <span role="alert">Screen changed. Review it and choose a key again.</span>
          : error ? <span role="alert">{error}</span>
          : choice ? <strong>{warnings[choice.key]}</strong>
          : login ? null
          : 'Keys go directly to the live pane. Check the prompt before answering.'}
      </small>
      {changed ? (
        <button onClick={() => setChanged(false)}>Back to keys</button>
      ) : choice ? (
        <div className="answer-confirm">
          {/* Keep confirmation away from the original key, especially Enter. */}
          <button className="confirm-danger" disabled={disabled || choice.view !== view}
            onClick={() => send({ key: choice.key })}>Send {choice.name}</button>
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
                } else void send({ key })
              }}>
              {Icon ? <Icon size={20} aria-hidden="true" /> : name}
            </button>
          ))}
        </div>
      )}
    </dialog>
  )
}
