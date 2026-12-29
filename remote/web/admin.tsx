import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ShieldAlert } from 'lucide-react'
import { duration, passwordNote, passwordProblem, type AdminRequest, type RemoteAdmin } from '../../src/remote/admin-text'
import type { Request } from '../../src/remote/protocol'
import type { Client } from './client'
import './admin.css'

/** Root requests of an agent, for the whole PC and not for one pane. */
export function Admin({ client, admin, quiet }: { client: Client; admin?: RemoteAdmin; quiet: boolean }) {
  const [notice, notify] = useState('')
  const [busy, setBusy] = useState(false)
  const [denying, setDenying] = useState(false)
  // Only report an end that this page saw begin.
  const active = useRef(false)
  const { request, session, outcome } = admin ?? {}
  const open = !!(request || session)
  useLayoutEffect(() => {
    if (open) {
      if (!active.current) notify('')
      active.current = true
    } else if (active.current && outcome) {
      active.current = false
      notify(outcome.text)
    }
  }, [open, outcome?.id])

  async function run(command: Omit<Request, 'id'>) {
    // Deny must not wait for an answer that is still on its way.
    const deny = command.op === 'admin.deny'
    if (deny ? denying : busy) return
    const working = deny ? setDenying : setBusy
    working(true)
    notify('')
    const wipe = () => { if (command.admin) delete command.admin.password }
    const reply = await client.request(command, wipe)
    // Also when it was never sent.
    wipe()
    working(false)
    if (reply.error) notify(reply.delivery === 'unknown'
      ? 'Not confirmed by the PC. Wait for the state shown here before you answer again.' : reply.error)
  }
  return <>
    {session && (
      <div className="admin-session" role="status">
        <ShieldAlert size={18} aria-hidden="true" />
        <span><b>Root session open · {session.label}</b>
          <small><bdi>{session.target}</bdi> · <bdi>{session.pane}</bdi>{session.jobs ? ' · ' + session.jobs + (session.jobs === 1 ? ' command' : ' commands') : ''}</small></span>
        <button disabled={busy || quiet || session.ending}
          onClick={() => void run({ op: 'admin.end', admin: { handle: session.handle } })}>
          {session.ending ? 'Ending…' : 'End now'}</button>
      </div>
    )}
    {request && <Card request={request} disabled={busy || denying || quiet} fixed={denying || quiet} run={run} />}
    {notice && <div className="admin-notice" role="alert"><span>{notice}</span>
      <button aria-label="Dismiss admin notice" onClick={() => notify('')}>×</button></div>}
  </>
}

function Card({ request, disabled, fixed, run }: {
  request: AdminRequest
  disabled: boolean
  /** Not even Deny is possible. */
  fixed: boolean
  run: (command: Omit<Request, 'id'>) => Promise<void>
}) {
  const { handle } = request
  const refusal = request.deny ?? handle
  const deny = refusal && <button disabled={fixed}
    onClick={() => void run({ op: 'admin.deny', admin: { handle: refusal } })}>Deny</button>
  return (
    <section className="admin-card" aria-label="Admin request">
      <h2><ShieldAlert size={20} aria-hidden="true" />An agent asks for root on {request.label}</h2>
      <dl>
        <dt>Server</dt><dd><bdi>{request.target}</bdi></dd>
        <dt>Host key</dt><dd><small>{request.fingerprint}</small></dd>
        <dt>Pane</dt><dd><bdi>{request.pane}</bdi></dd>
        <dt>Ends</dt><dd>after {duration(request.idleMinutes)} without use, 12 hours at most</dd>
        <dt>Reason</dt><dd><bdi>{request.reason}</bdi><small>Written by the agent, not checked</small></dd>
      </dl>
      {request.problem && <p role="alert">{request.problem} {request.attempts} {request.attempts === 1 ? 'attempt' : 'attempts'} left.</p>}
      {/* A typed password belongs to the request it was typed for. */}
      {handle ? <Password key={handle} disabled={disabled}
        send={password => void run({ op: 'admin.answer', admin: { handle, password } })} deny={deny} />
        : <><p role="status">Opening the session…</p><div className="admin-actions">{deny}</div></>}
      <small>{passwordNote}</small>
    </section>
  )
}

/** The text stays in the field: never in React state, storage or a form. */
function Password({ disabled, send, deny }: {
  disabled: boolean
  send: (password: string) => void
  deny: ReactNode
}) {
  const field = useRef<HTMLInputElement>(null)
  const [hint, setHint] = useState('')
  useLayoutEffect(() => {
    const input = field.current!
    function clear() {
      input.value = ''
      setHint('')
    }
    function hide() {
      if (document.hidden) clear()
    }
    window.addEventListener('pagehide', clear)
    document.addEventListener('visibilitychange', hide)
    return () => {
      input.value = ''
      window.removeEventListener('pagehide', clear)
      document.removeEventListener('visibilitychange', hide)
    }
  }, [])
  function submit() {
    const input = field.current!
    if (disabled) return
    const problem = passwordProblem(input.value)
    setHint(problem ?? '')
    if (problem) return
    const password = input.value
    input.value = ''
    send(password)
  }
  // Chrome ignores "off" for passwords and offers to save them. It leaves out
  // a field for a one-time code when it decides about that (form_data_parser.cc).
  return <>
    <label>sudo password
      <input ref={field} type="password" autoComplete="one-time-code" autoCorrect="off" autoCapitalize="none" spellCheck={false}
        enterKeyHint="go" data-bwignore="true" data-lpignore="true" data-1p-ignore="true" aria-describedby="admin-hint"
        onDrop={e => e.preventDefault()}
        onPaste={e => {
          // The browser would drop line breaks and paste a different password.
          const text = e.clipboardData.getData('text/plain')
          const problem = text && passwordProblem(text)
          if (!problem) return
          e.preventDefault()
          setHint(problem)
        }}
        onKeyDown={e => {
          if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
          e.preventDefault()
          submit()
        }} />
    </label>
    <small id="admin-hint" role="alert">{hint}</small>
    <div className="admin-actions">
      {deny}
      <button className="primary" disabled={disabled} onClick={submit}>Open root session</button>
    </div>
  </>
}
