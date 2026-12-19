import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Page, Response, Workspace } from '../../src/remote/protocol'
import type { Client } from './client'

type Recent = NonNullable<Response['recent']>[number]

export function Messages({ messages, agent }: { messages: Page['messages']; agent: string }) {
  return [...new Map(messages.map((m) => [m.key, m])).values()].map((m) =>
    m.role === 'tool' ? (
      <details key={m.key}>
        <summary>Tool activity</summary>
        <pre>{m.text}</pre>
      </details>
    ) : (
      <div className={m.role} key={m.key}>
        <small>{m.role === 'user' ? 'You' : agent}</small>
        <div>{m.text}</div>
      </div>
    ),
  )
}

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
  const [cooldown, wait] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  const [busy, lock] = useState(true)
  const [error, warn] = useState('')
  const thread = useRef<HTMLDivElement>(null)
  const mounted = useRef(false)
  const expires = useRef(0)

  async function list() {
    lock(true)
    select(undefined)
    show(undefined)
    setItems([])
    warn('')
    // The desktop accepts one scan every three seconds.
    wait(true)
    timer.current = window.setTimeout(() => wait(false), 3200)
    expires.current = Date.now() + 120000
    const r = await client.request({ op: 'session.list', workspaceId })
    lock(false)
    if (r.error || !r.recent) warn('Could not load recent sessions. Wait a few seconds and refresh.')
    else setItems(r.recent)
  }
  useEffect(() => {
    mounted.current = true
    void list()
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
    const r = await client.request({
      op: resume ? 'session.resume' : 'thread.get', workspaceId, recentId: item.id, before,
    })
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

  return (
    <section>
      <header>
        <button disabled={busy} onClick={() => {
          if (!selected || error) close()
          else {
            select(undefined)
            show(undefined)
          }
        }}>‹ {selected && !error ? 'Recent' : 'Sessions'}</button>
        <div className="title">
          <small>{workspace.name}</small>
          <b>{selected?.name ?? 'Recent sessions'}</b>
        </div>
        <button disabled={busy || cooldown} onClick={() => void list()}>Refresh</button>
      </header>
      {busy && <div role="status">Waiting for PC…</div>}
      {error ? (
        <article><p role="alert">{error}</p></article>
      ) : selected && page ? (
        <>
          <div className="thread" ref={thread}>
            {page.older && (
              <button disabled={busy} onClick={() => void open(selected, page.older)}>Earlier messages</button>
            )}
            {page.truncated && <p>Recent history only</p>}
            {!page.messages.length && <p>No messages yet.</p>}
            <Messages messages={page.messages} agent={selected.agent} />
          </div>
          <nav aria-label="Preview controls">
            <small>Read only</small>
            <button className="primary" disabled={busy} onClick={() => void open(selected, undefined, true)}>
              Resume on PC
            </button>
          </nav>
        </>
      ) : (
        <article>
          <h2>{workspace.name}</h2>
          {!busy && !items.length && <p>No inactive sessions found.</p>}
          {items.map((item) => (
            <button className="row recent" key={item.id} disabled={busy} onClick={() => void open(item)}>
              <span>
                <span>{item.name}</span>
                <small>{item.agent} · {new Date(item.updatedAtMs).toLocaleString()}</small>
              </span>
            </button>
          ))}
        </article>
      )}
    </section>
  )
}
