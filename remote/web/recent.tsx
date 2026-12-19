import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, ChevronRight, Eye, RefreshCw } from 'lucide-react'
import {
  RECENT_SCAN_INTERVAL_MS, RECENT_TTL_MS, recentListRequest, recentRequest,
  type Page, type Recent, type Workspace,
} from '../../src/remote/protocol'
import type { Client } from './client'
import { AgentIcon, agentName } from './agent'
import { Messages } from './messages'

// The PC throttles scans across all workspaces, including after leaving this view.
let nextScan = 0

// Only a user click mounts this view. Inventory changes never trigger a listing.
export function RecentSessions({ client, workspace, close }: {
  client: Client
  workspace: Workspace
  close: (notice?: string) => void
}) {
  const workspaceId = workspace.id
  const [items, setItems] = useState<Recent[]>([])
  const [selected, select] = useState<Recent>()
  const [page, show] = useState<Page>()
  const timer = useRef<number | undefined>(undefined)
  const [busy, lock] = useState(true)
  const [error, warn] = useState('')
  const thread = useRef<HTMLDivElement>(null)
  const mounted = useRef(false)
  const expires = useRef(0)

  function list() {
    lock(true)
    select(undefined)
    show(undefined)
    setItems([])
    warn('')
    timer.current = window.setTimeout(scan, Math.max(0, Math.ceil(nextScan - performance.now())))
  }
  async function scan() {
    if (!mounted.current) return
    nextScan = performance.now() + RECENT_SCAN_INTERVAL_MS
    expires.current = Date.now() + RECENT_TTL_MS
    const r = await client.request(recentListRequest(workspaceId))
    // Count from receipt so network latency can't shorten the server's interval.
    nextScan = performance.now() + RECENT_SCAN_INTERVAL_MS
    if (!mounted.current) return
    lock(false)
    if (r.error || !r.recent) warn('Could not load recent sessions. Wait a few seconds and refresh.')
    else setItems(r.recent)
  }
  useEffect(() => {
    mounted.current = true
    list()
    return () => {
      mounted.current = false
      clearTimeout(timer.current)
    }
  }, [])

  useLayoutEffect(() => {
    if (thread.current) thread.current.scrollTop = thread.current.scrollHeight
  }, [selected])

  async function open(item: Recent, before?: string, resume = false) {
    if (busy) return
    if (resume && !confirm('Resume “' + item.name + '” on your PC?')) return
    const stale = 'Session unavailable. Refresh recent sessions and try again.'
    if (Date.now() >= expires.current) {
      warn(stale)
      return
    }
    lock(true)
    const r = await client.request(
      recentRequest(resume ? 'session.resume' : 'thread.get', workspaceId, item.id, before),
    )
    if (!mounted.current) return
    lock(false)
    if (r.error) warn(stale)
    else if (resume) close('Session resumed on PC.')
    else if (!r.page?.found) warn('History unavailable. Refresh recent sessions to try again.')
    else {
      select(item)
      show({ ...r.page, messages: [...r.page.messages, ...(before && page ? page.messages : [])] })
    }
  }

  const back = selected && !error ? 'Back to recent sessions' : 'Back to workspaces'
  return (
    <section className="recent-view">
      <header>
        <button
          disabled={busy}
          aria-label={back}
          title={back}
          onClick={() => {
            if (!selected || error) close()
            else {
              select(undefined)
              show(undefined)
            }
          }}
        >
          <ArrowLeft size={20} aria-hidden="true" />
        </button>
        <div className="title">
          <small>{selected ? workspace.name : 'SwarmTerm'}</small>
          <b>{selected?.name ?? workspace.name}</b>
        </div>
        <button disabled={busy} onClick={list}>
          <RefreshCw size={16} aria-hidden="true" />Refresh
        </button>
      </header>
      {busy && <div role="status">Waiting for PC…</div>}
      {error ? (
        <article><p role="alert">{error}</p></article>
      ) : selected && page ? (
        <>
          <div className="thread" ref={thread}>
            {page.older && (
              <button className="earlier" disabled={busy} onClick={() => void open(selected, page.older)}>
                Earlier messages
              </button>
            )}
            {page.truncated && <p>Recent history only</p>}
            {!page.messages.length && <p>No messages yet.</p>}
            <Messages messages={page.messages} agent={selected.agent} />
          </div>
          <nav className="preview-controls" aria-label="Preview controls">
            <small><Eye size={16} aria-hidden="true" />Read only</small>
            <button className="primary" disabled={busy} onClick={() => void open(selected, undefined, true)}>
              Resume on PC
            </button>
          </nav>
        </>
      ) : (
        <article>
          <h1>Recent sessions</h1>
          <p>Preview an inactive session before resuming it on your PC.</p>
          {!busy && !items.length && <p>No inactive sessions found.</p>}
          {items.map((item) => (
            <button className="row recent" key={item.id} disabled={busy} onClick={() => void open(item)}>
              <AgentIcon agent={item.agent} />
              <span className="recent-label">
                <span>{item.name}</span>
                <small>{agentName(item.agent)} · {new Date(item.updatedAtMs).toLocaleString()}</small>
              </span>
              <ChevronRight size={17} aria-hidden="true" />
            </button>
          ))}
        </article>
      )}
    </section>
  )
}
