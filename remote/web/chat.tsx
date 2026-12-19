import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { MAX_PROMPT_LENGTH, supported, type Page, type Pane, type PaneCommand } from '../../src/remote/protocol'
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
  edit: (text: string) => void
  busy: boolean
  act: (command: PaneCommand) => void
}

// Remounted on a pane, generation change. History reads must not
// jump users back to the end of the conversation.
export function Chat({
  pane: p, saved, readLive, setMode, page, older, output, contentError, draft, edit, busy, act,
}: ChatProps) {
  const question = p.question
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
      <nav aria-label="Session controls">
        {p.history && (
          <button aria-pressed={!readLive} onClick={() => setMode(false)}>
            Chat
          </button>
        )}
        {!saved && (
          <button aria-pressed={readLive} onClick={() => setMode(true)}>
            Live output
          </button>
        )}
        {saved ? (
          p.history && <button disabled={busy} onClick={() => act({ op: 'session.resume' })}>Resume</button>
        ) : (
          <button
            disabled={busy}
            className="danger"
            onClick={() => {
              if (confirm('Close this pane?')) act({ op: 'pane.close' })
            }}
          >
            Close pane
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
          <pre>{output || 'Waiting for output…'}</pre>
        ) : (
          <>
            {(older ?? page)?.older && (
              <button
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
        <footer>
          {question ? (
            <>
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
            </>
          ) : p.status === 'working' ? (
            <button disabled={busy} onClick={() => act({ op: 'agent.interrupt' })}>Interrupt agent</button>
          ) : p.status === 'idle' ? (
            <>
              <textarea
                disabled={busy}
                value={draft}
                onChange={(e) => edit(e.target.value)}
                maxLength={MAX_PROMPT_LENGTH}
                aria-label={'Message ' + p.agent}
                placeholder={'Message ' + p.agent}
              />
              <button
                className="primary"
                disabled={busy || !draft.trim()}
                onClick={() => act({ op: 'prompt.send', text: draft })}
              >
                Send
              </button>
            </>
          ) : (
            <p>Check the live pane on your computer.</p>
          )}
        </footer>
      )}
    </>
  )
}
