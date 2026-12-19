import type { Workspace } from '../../src/remote/protocol'
import { draftIdentity, type Draft } from './drafts'

type DirectoryProps = {
  pc: string
  rows: Workspace[]
  previous: Draft[]
  expired: boolean
  busy: boolean
  filter: string
  search: (value: string) => void
  navigate: (target: string) => void
  browse: (workspace: Workspace) => void
  newAgent: (op: 'session.create' | 'workspace.create', workspaceId: string, paneId: string) => void
  act: (request: {
    op: 'workspace.rename' | 'workspace.close' | 'workspace.restore'
    workspaceId: string
    text?: string
  }) => void
}

export function Directory({
  pc, rows, previous, expired, busy, filter, search, navigate, browse, newAgent, act,
}: DirectoryProps) {
  const query = filter.trim().toLowerCase()
  const sessions = rows
    .map((x) => ({
      workspace: x,
      panes: x.panes.filter((a) => (x.name + ' ' + a.name + ' ' + a.agent).toLowerCase().includes(query)),
    }))
    .filter((x) => x.panes.length)
  return (
    <article>
      <small>PC · {pc.slice(0, 8)}</small>
      <h1>Sessions</h1>
      {expired && (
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
      {sessions.map(({ workspace: x, panes }) => {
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
                    {previous.some((d) => d.origin === draftIdentity(x.id + '/' + a.id, a.generation))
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
                onClick={() => browse(x)}
              >
                Recent sessions
              </button>
            )}
            <details>
              <summary>Workspace actions</summary>
              {x.saved ? (
                <button disabled={busy} onClick={() => act({ op: 'workspace.restore', workspaceId: x.id })}>
                  Restore workspace
                </button>
              ) : (
                <>
                  <button disabled={busy} onClick={() => newAgent('session.create', x.id, panes[0].id)}>
                    New session
                  </button>
                  <button disabled={busy} onClick={() => newAgent('workspace.create', x.id, panes[0].id)}>
                    New workspace here
                  </button>
                  <button
                    disabled={busy}
                    onClick={() => {
                      const text = prompt('Workspace name', x.name)
                      if (text) act({ op: 'workspace.rename', workspaceId: x.id, text })
                    }}
                  >
                    Rename
                  </button>
                  <button
                    disabled={busy}
                    onClick={() => {
                      if (confirm('Close all panes in ' + x.name + '?'))
                        act({ op: 'workspace.close', workspaceId: x.id })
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
  )
}
