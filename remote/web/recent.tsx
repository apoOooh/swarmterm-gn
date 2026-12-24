import { trail, type Route } from './navigation'
import { ResumeContext } from './resume-status'
import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, ChevronRight, Eye, History, RefreshCw, Search, X } from 'lucide-react'
import {
  RECENT_SCAN_INTERVAL_MS, RECENT_TTL_MS, recentListRequest, recentRequest, recentToolRequest,
  type Pane, type Recent, type Workspace,
} from '../../src/remote/protocol'
import type { Client } from './client'
import { AgentIcon, agentName } from './agent'
import { Thread, useHistory } from './thread'
import type { useSessionConfirmation } from './session-confirmation'

// The PC throttles scans across all workspaces, including after leaving this view.
let nextScan = 0
const uncertain = 'Resume result unknown'
const stale = 'Session unavailable. Refresh recent sessions and try again.'

// Only a user click mounts this view. Inventory changes never trigger a listing.
export function RecentSessions({ client, workspace, destination, confirmResume, close, restored }: {
  restored?: Route
  client: Client
  workspace: Workspace
  destination?: Pane
  confirmResume: ReturnType<typeof useSessionConfirmation>['resume']
  close: (direct?: boolean) => void
}) {
  const resumeStatus = useContext(ResumeContext)!
  const workspaceId = workspace.id
  const [items, setItems] = useState<Recent[]>([])
  const field = useRef<HTMLInputElement>(null)
  const [query, search] = useState('')
  const visible = items.filter(item => item.name.toLowerCase().includes(query.trim().toLowerCase()))
  const pane = destination && { paneId: destination.id, generation: destination.generation, action: destination.resumeHere }
  const resumeCommand = (item: Recent) => pane
    ? { op: 'pane.resume' as const, workspaceId, ...pane, recentId: item.id, confirmed: true }
    : recentRequest('session.resume', workspaceId, item.id)
  const [selected, select] = useState<Recent>()
  const timer = useRef<number | undefined>(undefined)
  const [busy, lock] = useState(true)
  const [error, warn] = useState('')
  const [note, setNote] = useState('')
  const mounted = useRef(false)
  const expires = useRef(0)
  const history = useHistory(async (read) => {
    // The PC decides whether this already verified preview may continue
    // beyond the list lifetime. Opening or resuming still requires a fresh list.
    if (!selected) return { id: '', error: stale }
    if (read.op === 'tool.get') return client.request(recentToolRequest(workspaceId, selected.id, read.detail))
    const r = await client.request(recentRequest(read.op, workspaceId, selected.id, read.before))
    return r.error || !r.page?.found ? { id: r.id, error: stale } : r
  })

  const request = useRef(0)
  const pendingPreview = useRef(restored?.preview)
  function list() {
    if (!pendingPreview.current && trail.current.preview) trail.visit({ ...trail.current, preview: undefined }, true)
    request.current++
    lock(true)
    select(undefined)
    history.clear()
    setItems([])
    setNote('')
    warn('')
    timer.current = window.setTimeout(scan, Math.max(0, Math.ceil(nextScan - performance.now())))
  }
  async function scan() {
    if (!mounted.current) return
    nextScan = performance.now() + RECENT_SCAN_INTERVAL_MS
    expires.current = Date.now() + RECENT_TTL_MS
    const r = await client.request({ ...recentListRequest(workspaceId), ...pane })
    // Count from receipt so network latency can't shorten the server's interval.
    nextScan = performance.now() + RECENT_SCAN_INTERVAL_MS
    if (!mounted.current) return
    lock(false)
    if (r.error || !r.recent) warn('Could not load recent sessions. Wait a few seconds and refresh.')
    else {
      setItems(r.recent)
      setNote(r.note ?? '')
    }
  }
  useEffect(() => {
    mounted.current = true
    list()
    return () => {
      mounted.current = false
      clearTimeout(timer.current)
    }
  }, [])

  function expired() {
    if (Date.now() < expires.current) return false
    warn(stale)
    return true
  }
  useLayoutEffect(() => {
    if (!restored) return
    if (busy && items.length) {
      request.current++
      lock(false)
    }
    pendingPreview.current = restored.preview
    if (!restored.preview && selected) {
      warn('')
      select(undefined)
      history.clear()
    }
  }, [restored])
  useEffect(() => {
    const preview = pendingPreview.current
    if (!preview || busy || error) return
    pendingPreview.current = undefined
    const item = items.find(row => row.id === preview)
    if (item) void open(item, false, true)
    else warn(stale)
  }, [busy, items, restored, error])
  async function open(item: Recent, resume = false, restoring = false) {
    if (busy || expired()) return
    const revision = ++request.current
    lock(true)
    if (resume) {
      const outcome = await resumeStatus.run(() => client.request(resumeCommand(item)), !!pane)
      if (!mounted.current || request.current !== revision) return
      lock(false)
      if (outcome === 'confirmed') close(true)
      else if (outcome === 'unknown') warn(uncertain)
      return
    }
    const r = await client.request(recentRequest('thread.get', workspaceId, item.id))
    if (!mounted.current || request.current !== revision) return
    lock(false)
    if (r.error || !r.page?.found) warn('History unavailable. Refresh recent sessions to try again.')
    else {
      if (!restoring) trail.visit({ ...trail.current, preview: item.id })
      select(item)
      history.dispatch({ type: 'watch', page: r.page })
    }
  }

  const back = selected && error !== uncertain ? 'Back to recent sessions' : pane ? 'Back to pane' : 'Back to workspaces'
  return (
    <section className="recent-view">
      <header>
        <button
          disabled={busy && !resumeStatus.pending}
          aria-label={back}
          title={back}
          onClick={() => {
            if (error === uncertain) close(true)
            else if (!selected) close()
            else {
              if (trail.current.preview && trail.back()) return
              select(undefined)
              warn('')
              history.clear()
            }
          }}
        >
          <ArrowLeft size={20} aria-hidden="true" />
        </button>
        <div className="title">
          <small>{selected ? workspace.name : 'SwarmTerm'}</small>
          <b>{selected?.name ?? workspace.name}</b>
        </div>
        {error !== uncertain && <button disabled={busy} onClick={list}>
          <RefreshCw size={16} aria-hidden="true" />{selected ? 'Refresh list' : 'Refresh'}
        </button>}
      </header>
      {busy && !resumeStatus.pending && <div role="status">Waiting for PC…</div>}
      {error === uncertain ? (
        <article>
          <h1>{error}</h1>
          <p>Check whether the session opened on your PC before trying again.</p>
          <button className="primary" onClick={() => close(true)}>{pane ? 'Return to pane' : 'Return to open sessions'}</button>
        </article>
      ) : error ? (
        <article><p role="alert">{error}</p></article>
      ) : selected ? (
        <>
          <Thread history={history} agent={selected.agent} />
          <nav className="preview-controls" aria-label="Preview controls">
            <small><Eye size={16} aria-hidden="true" />Read only</small>
            <button className="primary" disabled={busy || resumeStatus.pending} aria-haspopup="dialog"
              onClick={(e) => {
                if (busy || expired()) return
                confirmResume(e.currentTarget, workspace, selected.name, () => void open(selected, true),
                  pane ? resumeCommand(selected) : undefined)
              }}>
              {busy && resumeStatus.pending ? 'Resuming…' : pane ? 'Resume here' : 'Resume on PC'}
            </button>
          </nav>
        </>
      ) : (
        <article>
          <h1>Recent sessions</h1>
          <p>{destination
            ? 'Choose a conversation from this folder and account to resume in “' + destination.name + '”.'
            : 'Preview an inactive session before resuming it on your PC.'}</p>
          {!!items.length && <div className="workspace-search">
            <Search size={18} aria-hidden="true" />
            <input ref={field} type="search" aria-label="Search recent sessions" placeholder="Search recent sessions"
              value={query} onChange={event => search(event.target.value)} />
            {query && <button aria-label="Clear search" onClick={() => { search(''); field.current?.focus() }}>
              <X size={18} aria-hidden="true" />
            </button>}
          </div>}
          {!busy && !visible.length && (!!items.length || !note) && <div className="directory-empty">
            <History size={28} aria-hidden="true" />
            <p>{items.length ? 'No matching sessions.' : 'No inactive sessions found.'}</p>
          </div>}
          {visible.map((item) => (
            <button className="row recent" key={item.id} disabled={busy} onClick={() => void open(item)}>
              <AgentIcon agent={item.agent} />
              <span className="recent-label">
                <span>{item.name}</span>
                <small>{agentName(item.agent)} · {new Date(item.updatedAtMs).toLocaleString()}</small>
              </span>
              <ChevronRight size={17} aria-hidden="true" />
            </button>
          ))}
          {note && <p role="status">{note}</p>}
        </article>
      )}
    </section>
  )
}
