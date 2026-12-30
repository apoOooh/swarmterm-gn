import { SettingsButton } from './settings'
import { useLayoutEffect, useRef, useState } from 'react'
import {
  ArchiveRestore, ChevronDown, ChevronRight, Ellipsis, Folder, FolderPlus, FoldVertical,
  History, MessageSquarePlus, PanelTopClose, Pencil, Plus, Search, UnfoldVertical, X,
} from 'lucide-react'
import { supported, type Pane, type Workspace } from '../../src/remote/protocol'
import { AgentIcon, agentName } from './agent'
import { sessionUnavailable, type CreateIntent } from './create'
import { draftIdentity, type Draft } from './drafts'
import './navigator.css'
import { Tasks, type TaskAccess } from './tasks'
import { preserveReadingPosition } from './text-layout'

export type DirectoryProps = {
  switchOnly?: boolean
  allWorkspaces?: () => void
  tasks?: TaskAccess
  unread: (workspace: string, pane: Pane) => number
  rows: Workspace[]
  note?: string
  previous: Draft[]
  expired: boolean
  busy: boolean
  view: ReturnType<typeof useDirectoryView>
  current?: string
  navigate: (target: string) => void
  browse: (workspace: Workspace) => void
  create: (intent: CreateIntent) => void
  act: (request: {
    op: 'workspace.rename' | 'workspace.close' | 'workspace.restore'
    workspaceId: string
    text?: string
  }, trigger: HTMLButtonElement) => void
}

// Retain navigation across conversations, history previews and transient disconnects.
// Scope this to the connected PC. No workspace data goes into browser storage.
export function useDirectoryView(initialSaved = false) {
  const [saved, select] = useState(initialSaved)
  const [filter, setFilter] = useState('')
  const [normal, setNormal] = useState<string[]>([])
  const [matches, setMatches] = useState<string[]>([])
  const collapsed = filter.trim() ? matches : normal
  const scroll = useRef<DirectoryPosition>({ top: 0 })
  function search(value: string) {
    setFilter(value)
    // Show matches even when the workspace was collapsed before searching.
    setMatches([])
  }
  function toggle(visible: string[]) {
    const set = filter.trim() ? setMatches : setNormal
    set((ids) => {
      const other = ids.filter((id) => !visible.includes(id))
      return visible.every((id) => ids.includes(id)) ? other : [...other, ...visible]
    })
  }
  function reveal(workspaceId: string) {
    select(false)
    search('')
    setNormal((ids) => ids.filter((id) => id !== workspaceId))
  }
  return { saved, select, filter, search, collapsed, toggle, scroll, reveal }
}

const states: Record<string, string> = {
  working: 'Working', blocked: 'Needs input', idle: 'Idle', saved: 'Saved',
}

export function paneStatusLabel(pane: Pane) {
  return states[pane.status] ?? (supported(pane.agent) ? 'Unknown' : 'Read only')
}

export function PaneState({ pane, compact = false }: { pane: Pane; compact?: boolean }) {
  const label = paneStatusLabel(pane)
  const status = <span className="pane-state" data-state={pane.status} title={compact ? label : undefined}>
    {!compact && label}
  </span>
  const count = pane.subagents
  if (pane.agent !== 'claude-code' || pane.status === 'saved' || !count || !Number.isSafeInteger(count) || count < 1)
    return status
  const agents = count + (count === 1 ? ' subagent' : ' subagents')
  return (
    <span className="pane-activity">
      {status}
      <span title={agents + ' running'}>{agents}</span>
    </span>
  )
}

function WorkspaceActions({ workspace, busy, act }: Pick<DirectoryProps, 'busy' | 'act'> & {
  workspace: Workspace
}) {
  const { id, name } = workspace
  function rename(trigger: HTMLButtonElement) {
    const text = prompt('Workspace name', name)
    if (text) act({ op: 'workspace.rename', workspaceId: id, text }, trigger)
  }
  return (
    <details className="workspace-actions">
      <summary aria-label={'Workspace actions for ' + name} title="Workspace actions">
        <Ellipsis aria-hidden="true" size={20} />
      </summary>
      <div>
        <button disabled={busy} onClick={(e) => rename(e.currentTarget)}>
          <Pencil aria-hidden="true" size={16} /> Rename
        </button>
        <button className="danger" disabled={busy} aria-haspopup="dialog"
          onClick={(e) => act({ op: 'workspace.close', workspaceId: id }, e.currentTarget)}>
          <PanelTopClose aria-hidden="true" size={16} /> Close workspace
        </button>
      </div>
    </details>
  )
}

// Search must not renumber the list, and only the PC knows its visible pane numbers.
function panePosition({ panes }: Workspace, pane: Pane) {
  const automatic = pane.name.startsWith((pane.agent || 'Shell') + ' · ') ||
    (pane.agent === 'terminal' && pane.name.startsWith('Shell · '))
  const ambiguous = panes.length > 1 &&
    (automatic || panes.some((other) => other.id !== pane.id && other.name === pane.name))
  if (!ambiguous) return pane.number === null ? 'Parked' : undefined
  if (pane.number != null) return 'Pane ' + pane.number
  const position = 'List item ' + (panes.indexOf(pane) + 1)
  return pane.number === null ? 'Parked · ' + position : position
}

function newFiles(count: number) {
  return count === 1 ? '1 new file' : count + ' new files'
}

function PaneRow({ target, unread, pane, position, draft, current, busy, open }: {
  target: string
  pane: Pane
  unread: number
  position?: string
  draft: boolean
  current: boolean
  busy: boolean
  open: () => void
}) {
  const readOnly = !supported(pane.agent)
  const showState = !readOnly || pane.status !== 'unknown'
  return (
    <button className="row" data-directory-key={'pane-' + target} disabled={busy} aria-current={current || undefined} onClick={open}>
      <AgentIcon agent={pane.agent} />
      <span className="pane-label">
        <span>{pane.name}</span>
        <span className="pane-description" data-state={showState ? undefined : pane.status}>
          {agentName(pane.agent)}
          {position && ' · ' + position}
          {readOnly && ' · Read only'}
          {draft && <strong>Draft</strong>}
          {unread > 0 && <strong className="media-notice">{newFiles(unread)}</strong>}
        </span>
      </span>
      {showState && <PaneState pane={pane} />}
      <ChevronRight className="pane-arrow" aria-hidden="true" size={16} />
    </button>
  )
}

function matchingPanes(workspace: Workspace, query: string) {
  if (!query || workspace.name.toLowerCase().includes(query)) return workspace.panes
  return workspace.panes.filter((pane) =>
    [pane.name, pane.agent, agentName(pane.agent)].some((value) => value.toLowerCase().includes(query)),
  )
}

export function Directory(props: DirectoryProps) {
  const { current, busy, create, rows } = props
  const savedOnly = rows.length > 0 && rows.every(w => w.saved)
  return (
    <div className={'directory-panel' + (current ? ' workspace-rail' : '')}>
      <WorkspaceList {...props} />
      {savedOnly && (
        <small className="create-hint">Restore a workspace before starting a new session or workspace.</small>
      )}
      <div className="create-bar" role="group" aria-label="Create">
        <button className="primary" disabled={busy || !rows.length || savedOnly} aria-haspopup="dialog"
          onClick={(e) => create({ op: 'session.create', trigger: e.currentTarget })}>
          <MessageSquarePlus aria-hidden="true" size={18} /> New session
        </button>
        <button className="new-workspace" disabled={busy || !rows.length || savedOnly} aria-haspopup="dialog"
          onClick={(e) => create({ op: 'workspace.create', trigger: e.currentTarget })}>
          <FolderPlus aria-hidden="true" size={18} /> New workspace
        </button>
      </div>
    </div>
  )
}

type DirectoryPosition = { top: number; key?: string; offset?: number }

function directoryPosition(el: HTMLElement): DirectoryPosition {
  const top = el.scrollTop
  if (!top) return { top }
  const bounds = el.getBoundingClientRect()
  for (const row of el.querySelectorAll<HTMLElement>('[data-directory-key]')) {
    const rect = row.getBoundingClientRect()
    if (rect.bottom > bounds.top && rect.top < bounds.bottom) {
      return { top, key: row.dataset.directoryKey, offset: rect.top - bounds.top }
    }
  }
  return { top }
}

function restoreDirectory(el: HTMLElement, saved: DirectoryPosition) {
  const row = saved.key && el.querySelector('[data-directory-key="' + CSS.escape(saved.key) + '"]')
  if (!row || saved.offset === undefined) {
    el.scrollTop = saved.top
    return
  }
  const rect = row.getBoundingClientRect()
  el.scrollTop += rect.top - el.getBoundingClientRect().top - Math.max(saved.offset, Math.min(0, 24 - rect.height))
}

export function WorkspaceList({
  unread, rows, note, previous, expired, busy, view, current, navigate, browse, create, act, switchOnly, tasks,
}: DirectoryProps) {
  const { filter, search, collapsed, toggle, scroll } = view
  const list = useRef<HTMLElement>(null)
  const loaded = rows.length > 0
  const input = useRef<HTMLInputElement>(null)
  // The wide rail precedes the chat in document order. Some tablet input
  // tools target the first editable field even with the caret in the draft.
  // Keep the filter visible but only mount its editor for explicit searches.
  const rail = !!current && !switchOnly
  const [editing, setEditing] = useState(false)
  const savedCount = rows.filter((x) => x.saved).length
  const openCount = rows.length - savedCount
  const saved = savedCount > 0 && (view.saved || !openCount)
  const searchLabel = 'Search ' + (saved ? 'saved' : 'open') + ' workspaces, panes or agents'
  const placeholder = 'Search workspaces or panes'
  const query = loaded ? filter.trim().toLowerCase() : ''
  const groups = rows.filter((w) => w.saved === saved)
    .map((workspace) => ({ workspace, panes: matchingPanes(workspace, query) }))
    .filter(({ workspace, panes }) => panes.length || !query || workspace.name.toLowerCase().includes(query))
  const visible = groups.map(({ workspace }) => workspace.id)
  const folded = visible.every((id) => collapsed.includes(id))
  const foldLabel = folded ? 'Expand all workspaces' : 'Collapse all workspaces'
  const FoldIcon = folded ? UnfoldVertical : FoldVertical
  const count = groups.reduce((n, group) => n + group.panes.length, 0)
  const drafts = new Set(previous.map((draft) => draft.origin))

  // The wide rail and the full overview have different row heights.
  useLayoutEffect(() => {
    const el = list.current
    if (!loaded || !el) return
    if (current) el.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
    else restoreDirectory(el, scroll.current)
    const stop = preserveReadingPosition(() => {
      const saved = directoryPosition(el)
      return () => restoreDirectory(el, saved)
    })
    return () => {
      stop()
      if (!current) scroll.current = directoryPosition(el)
    }
  }, [current, scroll, loaded])

  useLayoutEffect(() => {
    if (editing) input.current?.focus()
  }, [editing])

  function openPane(target: string) {
    setEditing(false)
    if (target === current && !switchOnly) return
    navigate(target)
  }
  function clearSearch() {
    search('')
    if (rail) setEditing(true)
    input.current?.focus()
  }

  return (
    <article
      className="workspace-directory"
      ref={list}
    >
      <div className="workspace-heading">
        <h1>Workspaces</h1>
        <span>{count} {query ? (count === 1 ? 'match' : 'matches') : (count === 1 ? 'pane' : 'panes')}</span>
        {!switchOnly && <SettingsButton icon />}
        {!switchOnly && tasks && <Tasks {...tasks} />}
        {visible.length > 1 && (
          <button title={foldLabel} aria-label={foldLabel} onClick={() => toggle(visible)}>
            <FoldIcon aria-hidden="true" size={18} />
            <span>{folded ? 'Expand all' : 'Collapse all'}</span>
          </button>
        )}
      </div>
      {expired && (
        <p role="alert">Connection or workspace changed. Check open sessions before reopening Recent sessions.</p>
      )}
      {note && <p role="alert">{note}</p>}
      <div className="directory-tools" hidden={!loaded}>
        <div className="workspace-scope" role="group" aria-label="Workspace list">
          <button aria-pressed={!saved} aria-label="Open" disabled={!openCount} onClick={() => view.select(false)}>
            Open <span>{openCount}</span>
          </button>
          <button aria-pressed={saved} aria-label="Saved" disabled={!savedCount} onClick={() => view.select(true)}>
            Saved <span>{savedCount}</span>
          </button>
        </div>
        <div className="workspace-search">
          <Search size={18} aria-hidden="true" />
          {rail && !editing ? (
            <button type="button" className="search-trigger" aria-label={searchLabel} onClick={() => setEditing(true)}>
              <span>{filter || placeholder}</span>
            </button>
          ) : (
            <input
              ref={input}
              type="search"
              aria-label={searchLabel}
              placeholder={placeholder}
              value={filter}
              onChange={(e) => search(e.target.value)}
              onBlur={() => setEditing(false)}
            />
          )}
          {filter && groups.length > 0 && <button aria-label="Clear search" title="Clear search" onClick={clearSearch}>
            <X size={18} aria-hidden="true" />
          </button>}
        </div>
      </div>
      {!groups.length && (
        <div className="directory-empty">
          <Folder aria-hidden="true" size={26} />
          <p>{query ? 'No matching workspaces or panes.' : 'Open a workspace on your PC to start a session or create another workspace.'}</p>
          {query && <button onClick={clearSearch}>Clear search</button>}
        </div>
      )}
      <div className="workspace-list">
        {groups.map(({ workspace, panes }) => {
          const { id, name } = workspace
          const expanded = !collapsed.includes(id)
          const here = !expanded && workspace.panes.some(p => id + '/' + p.id === current)
          const fresh = expanded || saved ? 0 : panes.reduce((n, p) => n + unread(id, p), 0)
          const needsInput = !expanded && panes.some((p) => p.status === 'blocked')
          const reason = sessionUnavailable(workspace)
          return (
            <div key={id} className="card" data-current={here || undefined} data-saved={saved || undefined}>
              <div className="workspace-head" data-directory-key={'workspace-' + id}>
                <h2 aria-label={name}>
                  <button aria-label={name} aria-description={panes.length === 1 ? '1 pane' : panes.length + ' panes'}
                    aria-expanded={expanded} onClick={() => toggle([id])}>
                    <ChevronDown aria-hidden="true" size={16} />
                    <Folder aria-hidden="true" size={18} />
                    <span className="workspace-name" title={name}>{name}</span>
                    <span className="pane-count">{panes.length}</span>
                  </button>
                </h2>
                {saved && (
                  <button className="restore-workspace" disabled={busy} aria-haspopup="dialog"
                    aria-description={name} onClick={e => act({ op: 'workspace.restore', workspaceId: id }, e.currentTarget)}>
                    <ArchiveRestore aria-hidden="true" size={17} /> Restore workspace
                  </button>
                )}
                {!saved && (
                  <button className="workspace-add" disabled={busy || !!reason} title={reason ?? 'New session in ' + name}
                    aria-label={'New session in ' + name} aria-haspopup="dialog"
                    onClick={(e) => create({ op: 'session.create', workspaceId: id, trigger: e.currentTarget })}>
                    <Plus size={19} aria-hidden="true" />
                  </button>
                )}
                {!current && !saved && (
                  <button className="workspace-history" disabled={busy} title="Recent sessions"
                    aria-label={'Recent sessions for ' + name} onClick={() => browse(workspace)}>
                    <History size={18} aria-hidden="true" />
                    <span>Recent</span>
                  </button>
                )}
              </div>
              {!current && !saved && (
                <WorkspaceActions workspace={workspace} busy={busy} act={act} />
              )}
              {fresh > 0 && <span className="collapsed-alert media-notice">{newFiles(fresh)}</span>}
              {needsInput && <span className="collapsed-alert">Needs input</span>}
              {expanded && panes.map((pane) => {
                const target = id + '/' + pane.id
                return <PaneRow target={target} unread={saved ? 0 : unread(id, pane)} key={pane.id} pane={pane} position={panePosition(workspace, pane)}
                  busy={busy} current={current === target}
                  draft={drafts.has(draftIdentity(target, pane.generation))} open={() => openPane(target)} />
              })}
              {expanded && !panes.length && <p>No panes in this workspace.</p>}
            </div>
          )
        })}
      </div>
    </article>
  )
}
