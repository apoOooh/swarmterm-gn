import { useEffect, useRef, useState } from 'react'
import { usePolicyStore } from '@/store/policy-store'
import { adminAnswer, adminDeny, adminEnd } from '@/tauri/admin'
import { adminPane, useAdmin } from './admin'
import { duration, outcomeText, passwordNote, passwordProblem, problemText } from './admin-text'

const button = 'rounded border p-2 disabled:opacity-50'

/** The same request as on the phone, and the open session. Whoever answers
 * first wins, because Rust accepts each ticket once. */
export function AdminReview() {
  const admin = useAdmin(s => s.admin)
  const blocked = usePolicyStore(s => s.policy.disableRemoteControl)
  const field = useRef<HTMLInputElement>(null)
  const [error, fail] = useState('')
  const request = admin?.request
  const session = admin?.session
  const outcome = admin?.outcome
  const [shown, show] = useState<string>()
  const ticket = request?.ticket
  // A typed password belongs to the attempt it was typed for.
  useEffect(() => {
    fail('')
    const input = field.current
    return () => { if (input) input.value = '' }
  }, [ticket])
  const active = useRef(false)
  useEffect(() => {
    if (request || session) {
      active.current = true
      show(undefined)
    } else if (active.current && outcome) {
      active.current = false
      show(outcomeText(outcome.label, outcome.code))
      const timer = setTimeout(() => show(undefined), 20000)
      return () => clearTimeout(timer)
    }
  }, [!!request, !!session, outcome?.id])
  if (blocked || !admin?.enabled) return null

  function submit() {
    const input = field.current
    if (!input || !request?.ticket) return
    const problem = passwordProblem(input.value)
    if (problem) return fail(problem)
    const password = input.value
    input.value = ''
    fail('')
    adminAnswer(request.id, request.ticket, password)
      .catch(() => fail('This request has changed. Check it and try again.'))
  }
  return <>
    {shown && !request && !session && (
      <div role="status" data-covers-webview className="fixed bottom-10 right-3 z-[100] rounded border border-border bg-card px-3 py-1 text-sm">{shown}</div>
    )}
    {request && (
      <aside role="alert" data-covers-webview data-keeps-focus className="fixed bottom-6 left-6 z-[9999] max-w-sm space-y-3 rounded-xl border border-border bg-card p-5 text-sm shadow-xl">
        <strong>An agent asks for root on {request.label}</strong>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 [overflow-wrap:anywhere]">
          <dt>Server</dt><dd><code>{request.target}</code></dd>
          <dt>Host key</dt><dd><code>{request.fingerprint}</code></dd>
          <dt>Pane</dt><dd><bdi>{adminPane(request.pane)}</bdi></dd>
          <dt>Ends</dt><dd>after {duration(request.idleMinutes)} without use, 12 hours at most</dd>
          <dt>Reason</dt><dd><bdi>{request.reason}</bdi><small className="block text-muted-foreground">Written by the agent, not checked</small></dd>
        </dl>
        {request.problem && <p role="alert" className="text-destructive">
          {problemText(request.problem)} {request.attempts} {request.attempts === 1 ? 'attempt' : 'attempts'} left.
        </p>}
        <label className="block">sudo password
          <input ref={field} key={ticket} type="password" autoComplete="off" spellCheck={false} disabled={!ticket}
            className="mt-1 block w-full rounded border bg-background p-2"
            onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); submit() } }} />
        </label>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <p className="text-muted-foreground">{passwordNote}</p>
        <div className="flex justify-between gap-4">
          <button className={button} onClick={() => void adminDeny(request.id).catch(() => undefined)}>Deny</button>
          <button className={button} disabled={!ticket} onClick={submit}>{ticket ? 'Open root session' : 'Opening…'}</button>
        </div>
      </aside>
    )}
  </>
}

/** In the title bar, which no preview webview can cover. */
export function AdminSessionStatus() {
  const session = useAdmin(s => s.admin?.session)
  if (!session) return null
  return (
    <div className="mr-1 flex h-7 max-w-[30vw] items-center gap-2 rounded-md bg-red-800 px-2 text-xs text-white"
      title={'Root session on ' + session.target + ' · ' + adminPane(session.pane) +
        (session.jobs ? ' · ' + session.jobs + (session.jobs === 1 ? ' command' : ' commands') : '')}>
      <span className="truncate">Root · {session.label}</span>
      <button type="button" data-tauri-drag-region="false" disabled={session.ending} className="shrink-0 underline"
        aria-label={'End root session on ' + session.label}
        onClick={() => void adminEnd(session.id).catch(() => undefined)}>{session.ending ? 'Ending…' : 'End now'}</button>
    </div>
  )
}
