import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, MessagesSquare, Square, SquareTerminal, X } from 'lucide-react'
import { MAX_PROMPT_LENGTH, supported, type Page, type Pane, type PaneCommand } from '../../src/remote/protocol'
import { agentName } from './agent'
import { MediaButton } from './media'
import { Messages } from './messages'

type ChatProps = {
  pane: Pane
  saved: boolean
  readLive: boolean
  setMode: (live: boolean) => void
  page?: Page
  older?: Page
  output: string
  contentError: string
  draft: string
  sending: boolean
  edit: (text: string) => void
  busy: boolean
  act: (command: PaneCommand) => void
}

// Remounted on a pane, generation change. History reads must not
// jump users back to the end of the conversation.
export function Chat({
  pane: p, saved, readLive, setMode, page, older, output, contentError, draft, sending, edit, busy, act,
}: ChatProps) {
  const scroll = useRef<HTMLDivElement>(null)
  const sticky = useRef(true)
  const lastTop = useRef(0)
  const [away, setAway] = useState(false)
  function latest() {
    sticky.current = true
    setAway(false)
  }
  function followBottom() {
    const el = scroll.current
    if (!sticky.current || !el) return
    el.scrollTop = el.scrollHeight
    lastTop.current = el.scrollTop
  }
  useLayoutEffect(latest, [readLive])
  useLayoutEffect(() => {
    if (older) {
      sticky.current = false
      lastTop.current = scroll.current?.scrollTop ?? 0
      setAway(true)
    }
  }, [older])
  // Measure after Latest leaves the flex layout, not at its old height.
  useLayoutEffect(followBottom, [away, page, output, readLive])
  useEffect(() => {
    if (!scroll.current) return
    const resize = new ResizeObserver(followBottom)
    resize.observe(scroll.current)
    return () => resize.disconnect()
  }, [])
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
            <button className="primary" disabled={busy} onClick={() => act({ op: 'session.resume' })}>Resume</button>
          )
        ) : (
          <button
            disabled={busy}
            className="danger"
            aria-label="Close pane"
            title="Close pane"
            onClick={() => {
              if (confirm('Close this pane?')) act({ op: 'pane.close' })
            }}
          >
            <X size={18} aria-hidden="true" />
            <span>Close pane</span>
          </button>
        )}
      </nav>
      <div
        className="thread"
        ref={scroll}
        onScroll={(e) => {
          const el = e.currentTarget
          // WebKit can deliver a queued scroll after the viewport shrinks,
          // before ResizeObserver. A larger gap alone is not a scroll up.
          const movement = el.scrollTop - lastTop.current
          lastTop.current = el.scrollTop
          const gap = el.scrollHeight - el.clientHeight - el.scrollTop
          if (movement < 0 && gap >= 48) {
            sticky.current = false
            setAway(true)
          } else if (movement > 0 && gap < 48) {
            latest()
          }
        }}
      >
        {contentError ? (
          <p role="alert">{contentError}</p>
        ) : saved && !p.history ? (
          <p>Restore this workspace to view its live panes.</p>
        ) : readLive ? (
          <pre className="output">{output || 'Waiting for output…'}</pre>
        ) : (
          <>
            {(older ?? page)?.older && (
              <button
                className="earlier"
                disabled={busy}
                onClick={() => act({ op: 'thread.get', before: (older ?? page)?.older })}
              >
                Earlier messages
              </button>
            )}
            {page?.truncated && <p>Recent history only</p>}
            {page && !page.found && <p>History unavailable. Check live output.</p>}
            {page?.found && !page.messages.length && <p>No messages yet.</p>}
            {!page && <p>Reading conversation…</p>}
            <Messages
              agent={p.agent}
              messages={[...(older?.messages ?? []), ...(page?.messages ?? [])]}
            />
          </>
        )}
      </div>
      {away && <button className="latest" onClick={latest}>↓ Latest</button>}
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
          disabled={busy}
          onClick={() => {
            if (confirm('Submit the currently highlighted answer?'))
              act({ op: 'agent.answer', text: question })
          }}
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
          disabled={busy}
          aria-label="Interrupt agent"
          title="Interrupt agent"
          onClick={() => act({ op: 'agent.interrupt' })}
        >
          <Square size={14} fill="currentColor" aria-hidden="true" />
          <span>Interrupt</span>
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
        onClick={() => act({ op: 'prompt.send', text: draft })}
      >
        Send
      </button>
    </footer>
  )
}
