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
  enterFrom?: string
  trigger: HTMLButtonElement
  read: ReadScreen
  pane: Pane
  press: (input: Input, view: string, confirmed?: true) => Promise<Response | undefined>
  close: () => void
}

// Android password managers can intercept paste in a password input. Use a
// visually masked, single-row editor. Keep the code out of React state, forms
// and chat. Only a new desktop view should replace the editor during polling.
function LoginCode({ disabled, paste, editing }: {
  disabled: boolean
  paste: (code: string) => void
  editing: (active: boolean) => void
}) {
  const field = useRef<HTMLTextAreaElement>(null)
  const [valid, setValid] = useState<boolean>()
  const [hint, setHint] = useState('')
  const revision = useRef(0)
  useLayoutEffect(() => {
    const input = field.current!
    function clear() {
      revision.current++
      input.value = ''
      setValid(undefined)
      setHint('')
    }
    // A clipboard permission prompt or the keyboard can blur the window.
    // The parent closes on visibility loss. Also clear on page navigation.
    window.addEventListener('pagehide', clear)
    return () => {
      revision.current++
      input.value = ''
      window.removeEventListener('pagehide', clear)
    }
  }, [])

  function update(raw: string, pasted = false) {
    const input = field.current
    if (!input) return
    revision.current++
    const code = raw.trim()
    const ok = validLoginCode(code)
    if (pasted || /[\r\n]/.test(raw)) input.value = ok ? code : ''
    editing(!!input.value)
    setValid(ok || (raw || pasted ? false : undefined))
    setHint(ok ? 'Code ready. Send code types it into Claude without Enter.' :
      raw || pasted ? 'Paste one code without internal spaces or line breaks.' : '')
  }

  async function fromClipboard() {
    const attempt = ++revision.current
    const input = field.current!
    input.value = ''
    editing(true)
    setValid(undefined)
    setHint('Reading clipboard…')
    try {
      const value = await navigator.clipboard.readText()
      if (attempt !== revision.current || document.hidden) return
      if (value) return update(value, true)
    } catch {
      // The browser may restrict direct clipboard access. Native paste still works.
    }
    if (attempt !== revision.current || document.hidden) return
    editing(false)
    setHint('Clipboard unavailable. Touch and hold the code field, then choose Paste.')
    input.focus()
  }
  return (
    <div className="login-code">
      <textarea ref={field} rows={1} wrap="off" aria-label="Claude login code" placeholder="Claude login code"
        autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false}
        data-bwignore="true" data-lpignore="true" data-1p-ignore="true"
        aria-invalid={valid === false} aria-describedby="code-hint"
        onCopy={e => e.preventDefault()} onCut={e => e.preventDefault()}
        onDragStart={e => e.preventDefault()}
        onDrop={e => e.preventDefault()}
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.preventDefault()
        }}
        onPaste={e => {
          // Leave ordinary paste to the browser. Some keyboards only expose
          // text in the input event. Intervene for whitespace or invalid data
          // before a multiline paste can be mistaken for a different code.
          const raw = e.clipboardData?.getData('text/plain')
          if (!raw || validLoginCode(raw)) return
          e.preventDefault()
          update(raw, true)
        }}
        onInput={e => update(e.currentTarget.value)} />
      <span className="code-mask" aria-hidden="true">••••••••</span>
      <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => void fromClipboard()}>Paste</button>
      <button type="button" className="primary" disabled={disabled || !valid} onMouseDown={e => e.preventDefault()} onClick={() => {
        const code = field.current?.value.trim()
        if (!disabled && validLoginCode(code)) paste(code)
      }}>Send code</button>
      <small id="code-hint" aria-live="polite">
        {hint || 'Claude may display the code. Paste fills this field only.'}
      </small>
    </div>
  )
}

/** Separate from menu detection and from the chat composer. Read the actual
 * pane even if Live output is paused on scrollback or Chat shows a draft. */
export function ManualAnswer({ enterFrom, trigger, read, pane, press, close }: Props) {
  const dialog = useDialog(trigger, 'h2')
  const [choice, ask] = useState<Choice>()
  const returnKey = useRef<Key>(undefined)
  const [pending, setPending] = useState<'key' | 'code'>()
  const [error, fail] = useState('')
  const [changed, setChanged] = useState(false)
  const editingView = useRef<string>(undefined)
  // Keep the controls stable through ordinary polling for up to ten seconds.
  // The PC rechecks the exact view on every key and code submission.
  const preview = useLiveScreen(read, { paused: !!pending, maxReadMs: 10000 })
  const { text, view, waiting } = preview
  const disabled = !!pending || !preview.ready || !view
  const login = pane.agent === 'claude-code' && preview.codeEntry && !!view
  useLayoutEffect(() => {
    // Cancel swaps the confirmation row back to fresh key buttons.
    const key = returnKey.current
    returnKey.current = undefined
    if (key) dialog.current?.querySelector<HTMLButtonElement>(`[data-key="${key}"]`)?.focus()
  }, [choice, changed, dialog])
  useLayoutEffect(() => {
    // A changed view unmounts the field and invalidates clipboard reads.
    // Explain the reset without holding on to any part of the code.
    if (editingView.current && (!login || editingView.current !== view)) {
      editingView.current = undefined
      fail('Login screen changed. Check the prompt and paste your code again.')
    }
  }, [login, view])
  useLayoutEffect(() => {
    function hide() {
      if (document.hidden) close()
    }
    document.addEventListener('visibilitychange', hide)
    return () => document.removeEventListener('visibilitychange', hide)
  }, [close])

  // The Live output shortcut can open confirmation, never submit it.
  const requested = useRef(enterFrom)
  useLayoutEffect(() => {
    if (requested.current === undefined || waiting) return
    const expected = requested.current
    requested.current = undefined
    if (view && !login && text && text === expected.trimEnd()) ask({ key: 'enter', name: 'Enter', view })
    else setChanged(true)
  }, [waiting, text, view, login])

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
    editingView.current = undefined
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
        <LoginCode key={view} disabled={disabled} paste={text => void send({ text })}
          editing={active => {
            editingView.current = active ? view : undefined
            if (active) fail('')
          }} />}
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
        <button autoFocus onClick={() => { returnKey.current = 'enter'; setChanged(false) }}>Back to keys</button>
      ) : choice ? (
        <div className="answer-confirm">
          {/* Keep confirmation away from the original key, especially Enter. */}
          <button className="confirm-danger" disabled={disabled || choice.view !== view}
            onClick={() => send({ key: choice.key })}>Send {choice.name}</button>
          <button autoFocus onClick={() => { returnKey.current = choice.key; ask(undefined) }}>Cancel</button>
        </div>
      ) : (
        <div className="answer-keys">
          {keys.map(([key, name, Icon]) => (
            <button key={key} data-key={key} aria-label={name} disabled={disabled} className={key === 'enter' ? 'primary' : undefined}
              onClick={() => {
                if (!view || !preview.current()) return
                if (key === 'escape' || key === 'tab' || key === 'space' || key === 'enter') {
                  editingView.current = undefined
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
