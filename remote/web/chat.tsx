import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, MessagesSquare, Square, SquareTerminal, X } from 'lucide-react'
import { MAX_PROMPT_LENGTH, supported, type Pane, type PaneCommand } from '../../src/remote/protocol'
import { agentName } from './agent'
import { MediaButton } from './media'
import { Thread, type useHistory } from './thread'

type ChatProps = {
  accounts?: React.ReactNode
  pane: Pane
  saved: boolean
  readLive: boolean
  setMode: (live: boolean) => void
  history: ReturnType<typeof useHistory>
  output: string
  contentError: string
  draft: string
  sending: boolean
  edit: (text: string) => void
  busy: boolean
  act: (command: PaneCommand, trigger: HTMLButtonElement) => void
}

export function Chat({
  accounts, pane: p, saved, readLive, setMode, history, output, contentError, draft, sending, edit, busy, act,
}: ChatProps) {
  return (
    <>
      <nav className="session-controls" aria-label="Session controls">
        {p.history && (
          <button aria-pressed={!readLive} onClick={() => setMode(false)}>
            <MessagesSquare size={16} aria-hidden="true" />
            Chat
          </button>
        )}
        {!saved && (
          <button aria-pressed={readLive} onClick={() => setMode(true)}>
            <SquareTerminal size={16} aria-hidden="true" />
            Live output
          </button>
        )}
        {!saved && <MediaButton />}
        {saved ? (
          p.history && (
            <button className="primary" disabled={busy} aria-haspopup="dialog"
              onClick={(e) => act({ op: 'session.resume' }, e.currentTarget)}>Resume</button>
          )
        ) : (
          <button
            disabled={busy}
            className="danger"
            aria-label="Close pane"
            title="Close pane"
            aria-haspopup="dialog"
            onClick={(e) => act({ op: 'pane.close' }, e.currentTarget)}
          >
            <X size={18} aria-hidden="true" />
            <span>Close pane</span>
          </button>
        )}
        {accounts}
      </nav>
      <Thread key={readLive ? 'live' : 'chat'} agent={p.agent} history={history}>
        {contentError && !history.stale ? (
          <p role="alert">{contentError}</p>
        ) : saved && !p.history ? (
          <p>Restore this workspace to view its live panes.</p>
        ) : readLive ? (
          <pre className="output">{output || 'Waiting for output…'}</pre>
        ) : null}
      </Thread>
      {!saved && supported(p.agent) && (
        <Composer pane={p} draft={draft} sending={sending} busy={busy} edit={edit} act={act} />
      )}
    </>
  )
}

type ComposerProps = Pick<ChatProps, 'pane' | 'draft' | 'sending' | 'busy' | 'edit' | 'act'>

function Composer({ pane, draft, sending, busy, edit, act }: ComposerProps) {
  const footer = useRef<HTMLElement>(null)
  const pointerDown = useRef(false)
  const [expanded, expand] = useState(false)
  function collapse() {
    footer.current?.querySelector('textarea')?.blur()
    expand(false)
  }
  useEffect(() => {
    if (!expanded) return
    // Wait for the click target to be established. Shrinking on pointer
    // blur would move Latest or a transcript link out from under the tap.
    function outside(e: MouseEvent) {
      if (e.target instanceof Node && !footer.current?.contains(e.target)) expand(false)
    }
    function track(e: MouseEvent) {
      pointerDown.current = e.type === 'mousedown'
    }
    document.addEventListener('mousedown', track, true)
    document.addEventListener('mouseup', track, true)
    document.addEventListener('click', outside, true)
    return () => {
      pointerDown.current = false
      document.removeEventListener('mousedown', track, true)
      document.removeEventListener('mouseup', track, true)
      document.removeEventListener('click', outside, true)
    }
  }, [expanded])
  const pending = useRef(sending)
  useLayoutEffect(() => {
    // Only the matching send acknowledgement clears the draft. Deleting
    // the last character by hand should leave room to continue writing.
    if (pending.current && !sending) expand(!!draft)
    pending.current = sending
  }, [sending, draft])
  const { agent, status, question } = pane
  if (status === 'blocked' && question) {
    return (
      <footer className="question">
        <pre>{question}</pre>
        <button
          disabled={busy || !pane.action}
          aria-haspopup="dialog"
          onClick={(e) => act({ op: 'agent.answer', text: question }, e.currentTarget)}
        >
          Confirm highlighted answer
        </button>
      </footer>
    )
  }
  if (question || (status !== 'idle' && status !== 'working')) {
    return <footer><p>Check the live pane on your computer.</p></footer>
  }

  // Keep the text field mounted (including focus, selection and IME) as the agent starts or finishes work.
  const working = status === 'working'
  return (
    <footer
      className={expanded ? 'composer expanded' : 'composer'}
      ref={footer}
      onBlur={(e) => {
        if (!pointerDown.current && !e.currentTarget.contains(e.relatedTarget)) expand(false)
      }}
      onKeyDown={(e) => {
        if (!e.nativeEvent.isComposing && e.key === 'Escape') collapse()
      }}
      onMouseDown={(e) => {
        // Keep the keyboard and control positions stable through a tap.
        if (e.target instanceof Element && e.target.closest('button')) e.preventDefault()
      }}
    >
      {working && (
        <button
          className="interrupt"
          disabled={busy || !pane.action}
          aria-label="Interrupt agent"
          title="Interrupt agent"
          aria-haspopup="dialog"
          onClick={(e) => act({ op: 'agent.interrupt' }, e.currentTarget)}
        >
          <Square size={17} fill="currentColor" aria-hidden="true" />
        </button>
      )}
      <div className="message-field">
        {expanded && <div className="message-size" aria-hidden="true">{draft + ' '}</div>}
        <textarea
          readOnly={sending}
          value={draft}
          onFocus={() => expand(true)}
          onClick={() => expand(true)}
          onChange={(e) => {
            expand(true)
            edit(e.target.value)
          }}
          maxLength={MAX_PROMPT_LENGTH}
          aria-label={'Message ' + agent}
          placeholder={(working ? 'Steer ' : 'Message ') + agentName(agent)}
        />
      </div>
      {expanded && (
        <button
          className="collapse-editor"
          aria-label="Collapse editor"
          title="Collapse editor"
          onClick={collapse}
        >
          <ChevronDown size={20} aria-hidden="true" />
        </button>
      )}
      <button
        className="primary"
        disabled={busy || !draft.trim()}
        onClick={(e) => act({ op: 'prompt.send', text: draft }, e.currentTarget)}
      >
        Send
      </button>
    </footer>
  )
}
