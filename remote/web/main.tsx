import { createRoot } from 'react-dom/client'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Client, post, pairing, forget, pendingPair, cancelPair } from './client'
import { valid } from '../../src/remote/channel'
import { supported, type Workspace, type Request, type Page, type Response } from '../../src/remote/protocol'
import { Messages, RecentSessions } from './recent'
import './style.css'

type Device = { id: string; online: boolean; seen: number }
// Some mobile browsers resize only the visual viewport for the keyboard.
const viewport = window.visualViewport
if (viewport) {
  const resize = () => {
    if (viewport.scale === 1) document.documentElement.style.setProperty('--height', viewport.height + 'px')
  }
  viewport.addEventListener('resize', resize)
  resize()
}

const fragment = new URLSearchParams(location.hash.slice(1))
for (const field of ['pair', 'enroll']) {
  const v = fragment.get(field)
  if (v) sessionStorage.setItem(field, v)
}
history.replaceState(null, '', '/')
const signIn = () => location.assign('/auth/login')
const reload = () => location.reload()

function Home() {
  const [devices, set] = useState<Device[]>([])
  const [error, warn] = useState('')
  const [pc, select] = useState('')
  const [enroll, enrolling] = useState(sessionStorage.getItem('enroll'))
  const [loaded, show] = useState(false)
  const auto = useRef(true)
  async function connect(id: string) {
    auto.current = false
    const key = await pairing(id)
    if (key) {
      warn('')
      select(id)
    } else warn('Open Settings → Remote control on the PC and scan its QR code.')
  }
  useEffect(() => {
    if (pc) return
    let alive = true
    async function load() {
      try {
        const r = await fetch('/api/devices', { cache: 'no-store' })
        if (!alive) return
        if (r.status === 401) {
          signIn()
          return
        }
        if (!r.ok) throw Error()
        const rows: Device[] = await r.json()
        if (!alive) return
        set(rows)
        show(true)
        if (auto.current && !enroll) {
          const target =
            sessionStorage.getItem('pair')?.split('.')[0] ??
            localStorage.getItem('pc') ??
            (rows.length === 1 ? rows[0].id : '')
          if (rows.some((d) => d.id === target && d.online) && target) {
            auto.current = false
            await connect(target)
          }
        }
      } catch {
        warn('Cannot reach SwarmTerm. Check your connection.')
      }
    }
    void load()
    const timer = setInterval(load, 5000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [pc, enroll])
  if (pc)
    return (
      <Session
        key={pc}
        pc={pc}
        leave={(message) => {
          select('')
          warn(message)
        }}
      />
    )
  return (
    <section>
      <header>
        <b>SwarmTerm</b>
        <button
          onClick={() =>
            post('logout')
              .then(() => location.assign('/signed-out.html'))
              .catch(() => warn('Logout failed'))
          }
        >
          Sign out
        </button>
      </header>
      <article>
        <small>REMOTE CONTROL</small>
        <h1>Your computers</h1>
        {error && <p role="alert">{error}</p>}
        {sessionStorage.getItem('pair') && (
          <button onClick={() => {
            sessionStorage.removeItem('pair')
            auto.current = false
            warn('Pairing cancelled. Connect with a saved key or scan a new code.')
          }}>Cancel pairing</button>
        )}
        {loaded && enroll && valid(enroll) && (
          <div className="card">
            Only register your own PC. Check that its settings show <b>{enroll.slice(0, 8)}</b>.
            <button
              className="primary"
              onClick={() =>
                post('enroll', enroll)
                  .then(() => {
                    sessionStorage.removeItem('enroll')
                    enrolling(null)
                    warn('Return to SwarmTerm to pair your phone.')
                  })
                  .catch(() => warn('Enrollment expired. Turn off and enable again on the PC.'))
              }
            >
              Register this PC
            </button>
            <button
              onClick={() => {
                sessionStorage.removeItem('enroll')
                enrolling(null)
              }}
            >
              Cancel
            </button>
          </div>
        )}
        {loaded && !devices.length && !enroll && (
          <p>Enable remote control in SwarmTerm settings on your PC to get started.</p>
        )}
        {devices.map((d) => (
          <div key={d.id} className="card">
            <h2>PC · {d.id.slice(0, 8)}</h2>
            <p>{d.online ? 'Online' : 'Last seen ' + new Date(d.seen).toLocaleString()}</p>
            <button className="primary" disabled={!d.online} onClick={() => void connect(d.id)}>
              Connect
            </button>
            <button
              onClick={() => {
                if (confirm('Forget this browser key?')) void forget(d.id).then(reload)
              }}
            >
              Forget phone
            </button>
            <button
              onClick={() => {
                if (confirm('Unregister this computer for all phones?'))
                  void post('revoke', d.id)
                    .then(() => forget(d.id))
                    .then(reload)
                    .catch(() => warn('Sign in again'))
              }}
            >
              Revoke PC
            </button>
          </div>
        ))}
      </article>
    </section>
  )
}

function findPane(rows: Workspace[], target?: string) {
  const w = rows.find((x) => x.panes.some((p) => x.id + '/' + p.id === target))
  return { w, p: w?.panes.find((x) => w.id + '/' + x.id === target) }
}

function scope(w: Workspace) {
  return JSON.stringify([w.id, w.name, w.saved, w.panes.map((p) => [p.id, p.agent, p.generation])])
}

type Draft = { origin?: string; text: string; status: 'draft' | 'pending' | 'unknown' | 'sent' }
const emptyDraft: Draft = { text: '', status: 'draft' }

function Session({ pc, leave }: { pc: string; leave: (message: string) => void }) {
  const ref = useRef<Client | null>(null)
  const [ready, setReady] = useState(false)
  const [rows, setRows] = useState<Workspace[]>([])
  const [recent, browse] = useState<Workspace | 'expired'>()
  const [target, pick] = useState<string>()
  const [live, setLive] = useState(false)
  const [filter, search] = useState('')
  const [notice, notify] = useState('')
  const [busy, lock] = useState(false)
  const [creating, choose] = useState<{
    op: 'session.create' | 'workspace.create'
    workspaceId: string
    paneId: string
    generation?: string
  }>()
  const [page, show] = useState<Page>()
  const [output, display] = useState('')
  const [messages, updateMessages] = useState<{ active: Draft; previous: Draft[] }>({
    active: emptyDraft,
    previous: [],
  })
  const draft = messages.active.text
  function type(text: string) {
    updateMessages((m) => ({ ...m, active: { text, status: 'draft' } }))
  }
  const [older, history] = useState<Page>()
  const scroll = useRef<HTMLDivElement>(null)
  const sticky = useRef(true)
  const identity = useRef<string | undefined>(undefined)
  const { w, p } = findPane(rows, target)
  const [contentError, setContentError] = useState('')
  const endpoint = { workspaceId: w?.id, paneId: p?.id, generation: p?.generation, action: p?.action }
  const readLive = live || !p?.history
  const current = useRef(target)
  const revision = useRef(0)
  const [away, setAway] = useState(false)
  const query = filter.trim().toLowerCase()
  const sessions = rows
    .map((x) => ({
      ...x,
      panes: x.panes.filter((a) => (x.name + ' ' + a.name + ' ' + a.agent).toLowerCase().includes(query)),
    }))
    .filter((x) => x.panes.length)
  function latest() {
    sticky.current = true
    setAway(false)
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }
  useEffect(() => {
    let stopped = false
    let timer: number
    async function reconnect() {
      const r = await fetch('/api/devices', { cache: 'no-store' }).catch(() => undefined)
      const devices: Device[] | undefined = r?.ok ? await r.json().catch(() => undefined) : undefined
      if (stopped) return
      if (devices?.some((d) => d.id === pc)) {
        void start()
        return
      }
      if (r?.status === 401) notify('Session expired. Sign in again.')
      else if (devices) notify('Sign in with the account that owns this PC.')
      timer = window.setTimeout(reconnect, 5000)
    }
    async function start() {
      const key = await pairing(pc)
      if (stopped) return
      if (!key) {
        leave('Pair the phone again')
        return
      }
      ref.current = new Client(
        pc,
        key,
        (r: Response) => {
          if (r.id === 'verify') notify('Pairing code · ' + r.note)
          if (r.id === 'ready') {
            setReady(true)
            notify('')
          }
          if (r.workspaces) {
            const rows = r.workspaces
            browse((workspace) => {
              if (!workspace || workspace === 'expired') return workspace
              const updated = rows.find((x) => x.id === workspace.id)
              return updated && scope(updated) === scope(workspace) ? workspace : 'expired'
            })
            updateMessages((m) => {
              if (!m.previous.some((d) => d.origin)) return m
              const valid = new Set(rows.flatMap((x) => x.panes.map((p) =>
                JSON.stringify([x.id + '/' + p.id, p.generation]),
              )))
              return {
                ...m,
                previous: m.previous.map((d) =>
                  d.origin && !valid.has(d.origin) ? { ...d, origin: undefined } : d,
                ),
              }
            })
            choose((choice) => {
              if (choice?.op !== 'session.create') return choice
              const { p } = findPane(rows, choice.workspaceId + '/' + choice.paneId)
              return p && p.generation === choice.generation ? choice : undefined
            })
            const { p } = findPane(rows, current.current)
            if (current.current && (!p || p.generation !== identity.current)) {
              revision.current++
              latest()
              notify('Session changed. Check the conversation before sending.')
              show(undefined)
              history(undefined)
              display('')
              setContentError('')
              updateMessages((m) =>
                m.active.text ? { previous: [{ ...m.active, origin: undefined }, ...m.previous], active: emptyDraft } : m,
              )
              if (!p) {
                current.current = undefined
                pick(undefined)
              }
            }
            identity.current = p?.generation
            setRows(rows)
          }
          if (r.target && r.target === current.current && r.generation === identity.current) {
            setContentError(r.error ?? '')
            if (r.page) show(r.page)
            if (r.output !== undefined) display(r.output)
          }
        },
        (message) => {
          if (stopped) return
          revision.current++
          latest()
          browse((workspace) => workspace ? 'expired' : undefined)
          setReady(false)
          setContentError('')
          choose(undefined)
          setRows([])
          show(undefined)
          display('')
          history(undefined)
          notify(message)
          if (pendingPair(pc)) return
          timer = window.setTimeout(reconnect, 5000)
        },
      )
    }
    void start()
    return () => {
      stopped = true
      clearTimeout(timer)
      ref.current?.close()
    }
  }, [pc])
  useEffect(() => {
    if (!ready) return
    const requestedView = revision.current
    void ref.current
      ?.request({ op: 'watch', ...endpoint, text: readLive ? 'live' : 'chat' })
      .then((r) => {
        if (r.error && requestedView === revision.current) notify(r.error)
      })
  }, [ready, target, readLive, w?.id, p?.id, p?.generation])
  useLayoutEffect(() => {
    if (sticky.current) latest()
  }, [page, output, readLive])
  useEffect(() => {
    if (!scroll.current) return
    const resize = new ResizeObserver(() => {
      if (sticky.current) latest()
    })
    resize.observe(scroll.current)
    return () => resize.disconnect()
  }, [ready, target, p?.id])
  function navigate(value?: string, output = false) {
    if (value === target && (live === output || !p?.history)) return
    if (value !== target) {
      const origin = JSON.stringify([target, identity.current])
      const destination = JSON.stringify([value, findPane(rows, value).p?.generation])
      updateMessages(({ active, previous }) => {
        const parked = previous.find((d) => d.origin === destination)
        const rest = previous.filter((d) => d !== parked)
        return {
          active: parked ?? emptyDraft,
          previous: active.text ? [{ ...active, origin }, ...rest] : rest,
        }
      })
    }
    browse(undefined)
    choose(undefined)
    revision.current++
    show(undefined)
    history(undefined)
    display('')
    notify('')
    setLive(output)
    current.current = value
    identity.current = findPane(rows, value).p?.generation
    setContentError('')
    pick(value)
    latest()
  }
  async function act(op: Request['op'], options: Partial<Request> = {}) {
    if (!ref.current || busy || current.current !== target || identity.current !== endpoint.generation) return
    const requestedView = revision.current
    lock(true)
    notify('')
    if (op === 'prompt.send') {
      updateMessages((m) => ({ ...m, active: { ...m.active, status: 'pending' } }))
    }
    const r = await ref.current.request({ ...endpoint, op, ...options })
    lock(false)
    // Only one action can be in flight. Its message may have moved to
    // previous while the desktop assigned the first session ID.
    if (op === 'prompt.send') {
      updateMessages(({ active, previous }) => ({
        active: active.status !== 'pending' ? active : r.error ? { ...active, status: 'unknown' } : emptyDraft,
        previous: previous.map((m) =>
          m.status === 'pending' ? { ...m, status: r.error ? 'unknown' : 'sent' } : m,
        ),
      }))
    }
    if (current.current !== target || identity.current !== endpoint.generation) return
    if (op === 'thread.get' && requestedView !== revision.current) return
    if (r.error) {
      notify(r.error)
      return
    }
    if (r.page) {
      history({ ...r.page, messages: [...r.page.messages, ...(older?.messages ?? [])] })
      sticky.current = false
      setAway(true)
      return
    }
    if (r.note) notify(r.note)
    if (
      ['session.resume', 'workspace.restore', 'session.create', 'workspace.create', 'pane.close'].includes(op)
    )
      navigate()
  }
  function newAgent(op: 'session.create' | 'workspace.create', workspaceId: string, paneId: string) {
    const { p } = findPane(rows, workspaceId + '/' + paneId)
    if (op === 'session.create' && !p?.generation) return
    choose({ op, workspaceId, paneId, generation: p?.generation })
  }
  if (recent && recent !== 'expired' && ready && ref.current) {
    return (
      <RecentSessions
        client={ref.current}
        workspace={recent}
        close={(message) => {
          browse(undefined)
          notify(message ?? '')
        }}
      />
    )
  }
  const recovered = messages.previous.filter((d) => !d.origin)
  return (
    <section>
      <header>
        <button
          disabled={messages.active.status === 'pending'}
          onClick={() => {
            if (target) navigate()
            else if (!messages.previous.length || confirm('Discard previous messages and leave this PC?')) leave('')
          }}
        >
          ‹ {target ? 'Sessions' : 'PCs'}
        </button>
        <div className="title">
          {w && <small>{w.name}</small>}
          <b>{p?.name ?? 'SwarmTerm'}</b>
        </div>
        <small>{ready ? (p?.status ?? 'Online') : 'Connecting'}</small>
      </header>
      {creating && (
        <div className="card">
          <h2>Choose an agent</h2>
          {['codex', 'claude-code'].map((agent) => (
            <button
              key={agent}
              disabled={busy}
              onClick={() => {
                choose(undefined)
                void act(creating.op, { ...creating, agent })
              }}
            >
              {agent === 'codex' ? 'Codex' : 'Claude Code'}
            </button>
          ))}
          <button onClick={() => choose(undefined)}>Cancel</button>
        </div>
      )}
      {notice && (
        <div role="status">
          {notice}
          <button aria-label="Dismiss notice" onClick={() => notify('')}>×</button>
        </div>
      )}
      {recovered.length > 0 && (
        <div className="previous">
          {recovered.map((m, i) => (
            <details key={recovered.length - i}>
              <summary>
                {m.status === 'draft' ? 'Previous draft' :
                  m.status === 'sent' ? 'Sent to previous session' : 'Delivery unconfirmed'}
              </summary>
              <textarea aria-label="Previous message" readOnly value={m.text} onFocus={(e) => e.target.select()} />
              <button
                onClick={() => updateMessages((state) => ({
                  ...state,
                  previous: state.previous.filter((item) => item !== m),
                }))}
              >
                Discard previous message
              </button>
            </details>
          ))}
        </div>
      )}
      {messages.active.status === 'unknown' && <div role="alert">Send unconfirmed. Check the conversation before retrying.</div>}
      {!ready || (target && !p) ? (
        <article>
          <h2>Connecting to PC · {pc.slice(0, 8)}</h2>
          {pendingPair(pc) && (
            <>
              <p>Confirm pairing on your computer or cancel to use a saved key.</p>
              <button
                onClick={() => {
                  cancelPair(pc)
                  leave('Pairing cancelled. Connect with a saved key or scan a new code.')
                }}
              >
                Cancel pairing
              </button>
            </>
          )}
          {draft && (
            <>
              <p>Keep this tab open to retain your draft. Return here after signing in.</p>
              <textarea aria-label="Unsent draft" readOnly value={draft} onFocus={(e) => e.target.select()} />
            </>
          )}
          <button
            onClick={() => {
              window.open('/#reauth', '_blank', 'noopener')
            }}
          >
            Sign in again
          </button>
        </article>
      ) : !w || !p ? (
        <article>
          <small>PC · {pc.slice(0, 8)}</small>
          <h1>Sessions</h1>
          {recent === 'expired' && (
            <p role="alert">Connection or workspace changed. Check open sessions before reopening Recent sessions.</p>
          )}
          <input
            type="search"
            aria-label="Search workspaces and sessions"
            placeholder="Search workspaces and sessions"
            value={filter}
            onChange={(e) => search(e.target.value)}
          />
          {!sessions.length && (filter ? (
            <>
              <p>No matching sessions.</p>
              <button onClick={() => search('')}>Clear search</button>
            </>
          ) : (
            <p>Open a workspace on your PC to see its sessions here.</p>
          ))}
          {sessions.map((x) => {
            const panes = x.panes
            return (
              <div key={x.id} className="card">
                <h2>
                  {x.name} {x.saved && <small>Saved</small>}
                </h2>
                {panes.map((a) => (
                  <button className="row" key={a.id} onClick={() => navigate(x.id + '/' + a.id)}>
                    <span>
                      <span>{a.name}</span>
                      <small>
                        {a.agent}
                        {messages.previous.some((d) => d.origin === JSON.stringify([x.id + '/' + a.id, a.generation]))
                          ? ' · Draft' : ''}
                      </small>
                    </span>
                    <small data-state={a.status}>{a.status}</small>
                  </button>
                ))}
                {!x.saved && (
                  <button
                    disabled={busy}
                    aria-label={'Recent sessions for ' + x.name}
                    onClick={() => {
                      choose(undefined)
                      notify('')
                      browse(rows.find((w) => w.id === x.id))
                    }}
                  >
                    Recent sessions
                  </button>
                )}
                <details>
                  <summary>Workspace actions</summary>
                  {x.saved ? (
                    <button onClick={() => void act('workspace.restore', { workspaceId: x.id })}>
                      Restore workspace
                    </button>
                  ) : (
                    <>
                      <button onClick={() => newAgent('session.create', x.id, panes[0].id)}>
                        New session
                      </button>
                      <button onClick={() => newAgent('workspace.create', x.id, panes[0].id)}>
                        New workspace here
                      </button>
                      <button
                        onClick={() => {
                          const text = prompt('Workspace name', x.name)
                          if (text) void act('workspace.rename', { workspaceId: x.id, text })
                        }}
                      >
                        Rename
                      </button>
                      <button
                        onClick={() => {
                          if (confirm('Close all panes in ' + x.name + '?'))
                            void act('workspace.close', { workspaceId: x.id })
                        }}
                      >
                        Close
                      </button>
                    </>
                  )}
                </details>
              </div>
            )
          })}
        </article>
      ) : (
        <>
          <nav aria-label="Session controls">
            {p.history && (
              <button aria-pressed={!live} onClick={() => navigate(target)}>
                Chat
              </button>
            )}
            {!w.saved && (
              <button aria-pressed={readLive} onClick={() => navigate(target, true)}>
                Live output
              </button>
            )}
            {w.saved ? (
              p.history && <button onClick={() => void act('session.resume')}>Resume</button>
            ) : (
              <button
                className="danger"
                onClick={() => {
                  if (confirm('Close this pane?')) void act('pane.close')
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
              sticky.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
              setAway(!sticky.current)
            }}
          >
            {contentError ? (
              <p role="alert">{contentError}</p>
            ) : w.saved && !p.history ? (
              <p>Restore this workspace to view its live panes.</p>
            ) : readLive ? (
              <pre>{output || 'Waiting for output…'}</pre>
            ) : (
              <>
                {(older ?? page)?.older && (
                  <button
                    disabled={busy}
                    onClick={() => void act('thread.get', { before: (older ?? page)?.older })}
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
          {!w.saved && supported(p.agent) && (
            <footer>
              {p.question ? (
                <>
                  <pre>{p.question}</pre>
                  <button
                    onClick={() => {
                      if (confirm('Submit the currently highlighted answer?'))
                        void act('agent.answer', { text: p.question })
                    }}
                  >
                    Confirm highlighted answer
                  </button>
                </>
              ) : p.status === 'working' ? (
                <button onClick={() => void act('agent.interrupt')}>Interrupt agent</button>
              ) : p.status === 'idle' ? (
                <>
                  <textarea
                    disabled={busy}
                    value={draft}
                    onChange={(e) => type(e.target.value)}
                    maxLength={16000}
                    aria-label={'Message ' + p.agent}
                    placeholder={'Message ' + p.agent}
                  />
                  <button
                    className="primary"
                    disabled={busy || !draft.trim()}
                    onClick={() => void act('prompt.send', { text: draft })}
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
      )}
    </section>
  )
}
// The SSO callback always returns to /. Mark only the new tab so it never
// competes with the original session for the PC's single browser connection.
if (fragment.has('reauth')) {
  sessionStorage.setItem('reauth', '1')
  signIn()
} else if (sessionStorage.getItem('reauth') && !fragment.has('pair') && !fragment.has('enroll')) {
  sessionStorage.removeItem('reauth')
  document.getElementById('root')!.textContent = 'Return to your original tab to reconnect.'
} else {
  sessionStorage.removeItem('reauth')
  createRoot(document.getElementById('root')!).render(<Home />)
}
