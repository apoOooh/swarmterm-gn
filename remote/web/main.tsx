import { createRoot } from 'react-dom/client'
import { useEffect, useRef, useState } from 'react'
import { Client, post, pairing, forget, pendingPair, cancelPair } from './client'
import { valid } from '../../src/remote/channel'
import { supported, type Workspace, type Request, type Page, type Response } from '../../src/remote/protocol'
import './style.css'

type Device = { id: string; online: boolean; seen: number }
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

function Session({ pc, leave }: { pc: string; leave: (message: string) => void }) {
  const ref = useRef<Client | null>(null)
  const [ready, setReady] = useState(false)
  const [rows, setRows] = useState<Workspace[]>([])
  const [target, pick] = useState<string>()
  const [live, setLive] = useState(false)
  const [filter, search] = useState('')
  const [notice, notify] = useState('')
  const [busy, lock] = useState(false)
  const [creating, choose] = useState<{
    op: 'session.create' | 'workspace.create'
    workspaceId: string
    paneId: string
  }>()
  const [page, show] = useState<Page>()
  const [output, display] = useState('')
  const [draft, type] = useState('')
  const [older, history] = useState<Page>()
  const scroll = useRef<HTMLDivElement>(null)
  const sticky = useRef(true)
  const identity = useRef<string | undefined>(undefined)
  const [uncertain, setUncertain] = useState(false)
  const { w, p } = findPane(rows, target)
  const [contentError, setContentError] = useState('')
  const endpoint = { workspaceId: w?.id, paneId: p?.id, generation: p?.generation }
  const readLive = live || !p?.history
  const current = useRef(target)
  current.current = target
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
            const { p } = findPane(rows, current.current)
            if (current.current && (!p || p.generation !== identity.current)) {
              show(undefined)
              history(undefined)
              display('')
              setContentError('')
              type('')
              setUncertain(false)
              if (!p) {
                current.current = undefined
                pick(undefined)
              }
            }
            identity.current = p?.generation
            setRows(rows)
          }
          if (r.target && r.target === current.current) {
            setContentError(r.error ?? '')
            if (r.page) show(r.page)
            if (r.output !== undefined) display(r.output)
          }
        },
        (message) => {
          if (stopped) return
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
    void ref.current
      ?.request({ op: 'watch', workspaceId: w?.id, paneId: p?.id, text: readLive ? 'live' : 'chat' })
      .then((r) => {
        if (r.error) notify(r.error)
      })
  }, [ready, target, readLive, w?.id, p?.id, p?.generation])
  useEffect(() => {
    if (sticky.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [page, output])
  function navigate(value?: string, output = false) {
    if (value === target && (live === output || !p?.history)) return
    if (draft && !confirm('Discard the unsent draft?')) return
    type('')
    show(undefined)
    history(undefined)
    display('')
    notify('')
    setLive(output)
    current.current = value
    identity.current = findPane(rows, value).p?.generation
    setContentError('')
    setUncertain(false)
    pick(value)
    sticky.current = true
  }
  async function act(op: Request['op'], options: Partial<Request> = {}) {
    if (!ref.current || busy) return
    lock(true)
    notify('')
    const r = await ref.current.request({ ...endpoint, op, ...options })
    lock(false)
    if (current.current !== target || identity.current !== endpoint.generation) return
    if (r.error) {
      if (op === 'prompt.send' && current.current === target) setUncertain(true)
      notify(r.error)
      return
    }
    if (r.page) {
      history({ ...r.page, messages: [...r.page.messages, ...(older?.messages ?? [])] })
      sticky.current = false
      return
    }
    if (op === 'prompt.send') {
      type('')
      setUncertain(false)
    }
    if (r.note) notify(r.note)
    if (
      ['session.resume', 'workspace.restore', 'session.create', 'workspace.create', 'pane.close'].includes(op)
    )
      navigate()
  }
  function newAgent(op: 'session.create' | 'workspace.create', workspaceId: string, paneId: string) {
    choose({ op, workspaceId, paneId })
  }
  return (
    <section>
      <header>
        <button onClick={() => (target ? navigate() : leave(''))}>‹ {target ? 'Sessions' : 'PCs'}</button>
        <b>{p?.name ?? 'SwarmTerm'}</b>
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
        <div role="status" onClick={() => notify('')}>
          {notice}
        </div>
      )}
      {uncertain && <div role="alert">Send unconfirmed. Check the conversation before retrying.</div>}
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
          <input
            type="search"
            placeholder="Search workspaces and sessions"
            value={filter}
            onChange={(e) => search(e.target.value)}
          />
          {!rows.length && <p>No open or saved workspaces yet.</p>}
          {rows.map((x) => {
            const panes = x.panes.filter((a) =>
              (x.name + ' ' + a.name + ' ' + a.agent).toLowerCase().includes(filter.toLowerCase()),
            )
            if (!panes.length) return null
            return (
              <div key={x.id} className="card">
                <h2>
                  {x.name} {x.saved && <small>Saved</small>}
                </h2>
                {panes.map((a) => (
                  <button className="row" key={a.id} onClick={() => navigate(x.id + '/' + a.id)}>
                    <span>{a.name}</span>
                    <small data-state={a.status}>{a.status}</small>
                  </button>
                ))}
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
          <nav>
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
              sticky.current = el.scrollHeight - el.scrollTop - el.clientHeight < 70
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
                {!page && <p>Reading conversation…</p>}
                {[
                  ...new Map(
                    [...(older?.messages ?? []), ...(page?.messages ?? [])].map((m) => [m.key, m]),
                  ).values(),
                ].map((m) =>
                  m.role === 'tool' ? (
                    <details key={m.key}>
                      <summary>Tool activity</summary>
                      <pre>{m.text}</pre>
                    </details>
                  ) : (
                    <div className={m.role} key={m.key}>
                      <small>{m.role === 'user' ? 'You' : p.agent}</small>
                      <div>{m.text}</div>
                    </div>
                  ),
                )}
              </>
            )}
          </div>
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
  document.getElementById('root')!.textContent = 'Return to your original tab to reconnect.'
} else {
  sessionStorage.removeItem('reauth')
  createRoot(document.getElementById('root')!).render(<Home />)
}
