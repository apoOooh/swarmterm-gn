import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Folder, FolderPlus, MessageSquarePlus, Repeat, UserRound, X } from 'lucide-react'
import {
  MAX_WORKSPACE_NAME_LENGTH, WORKSPACE_ACCOUNT, validWorkspaceName,
  RECENT_TTL_MS, type Recent, type LaunchAgent, type RemotePool, type Response, type Workspace,
} from '../../src/remote/protocol'
import { Usage } from './accounts'
import { poolSummary } from './pools'
import { AgentIcon, agentName } from './agent'
import type { Client } from './client'
import { useDialog } from './dialog'
import { newDestination, sourceChanged, sourceFor, unavailable, type CreateIntent } from './create'
import { deferScan, scanDelay } from './recent-scan'
import './create-dialog.css'

type Props = {
  intent: CreateIntent
  canResume: boolean
  client: Client
  rows: Workspace[]
  launch?: LaunchAgent[]
  partial: boolean
  current?: string
  close: (notice?: string, reveal?: string) => void
  open: (destination: NonNullable<Response['created']>) => void
}

const legacy: LaunchAgent[] = [{ agent: 'codex', accounts: [] }, { agent: 'claude-code', accounts: [] }]
const checkWorkspaces = 'Check Workspaces on your PC before trying again.'

function labelFor(row: { name: string }, rows: { name: string }[]) {
  const duplicate = rows.some((other) => other !== row && row.name === other.name)
  return duplicate ? row.name + ' · ' + (rows.indexOf(row) + 1) : row.name
}

function Accounts({ usageAvailable, accounts, pools, session, value, select, busy }: {
  usageAvailable?: boolean
  accounts: LaunchAgent['accounts']
  pools: RemotePool[]
  session: boolean
  value?: string | null
  select: (account?: string) => void
  busy: boolean
}) {
  const options = session ? [{ name: 'Workspace setting', id: undefined }, ...accounts] : accounts
  return (
    <div role="group" aria-label="Account" className="create-accounts">
      <span className="create-label">{pools.length ? 'Account or pool' : 'Account'}</span>
      {pools.map(pool => (
        <button key={pool.id} aria-pressed={value === pool.id} disabled={busy || pool.partial} onClick={() => select(pool.id)}>
          <Repeat size={16} aria-hidden="true" />
          <span>Pool: {pool.name}<small className="pool-summary">{poolSummary(pool, accounts)}</small></span>
          {value === pool.id && <Check size={17} aria-hidden="true" />}
        </button>
      ))}
      {options.map((option) => {
        const Icon = option.id ? UserRound : Folder
        const selected = value === option.id
        return (
          <button key={option.id ?? 'workspace'} aria-pressed={selected} disabled={busy}
            onClick={() => select(option.id)}>
            <Icon size={16} aria-hidden="true" />
            <span>{labelFor(option, options)}
              {usageAvailable && option.id && <Usage usage={option.usage} />}
            </span>
            {selected && <Check size={17} aria-hidden="true" />}
          </button>
        )
      })}
    </div>
  )
}

export function CreateDialog({ intent, canResume, client, rows, launch, partial, current, close, open }: Props) {
  const dialog = useDialog(intent.trigger, 'h2')
  const [op, setOp] = useState(intent.op)
  const session = op === 'session.create'
  const Icon = session ? MessageSquarePlus : FolderPlus
  const workspaces = rows.filter((w) => !w.saved)
  const [source, setSource] = useState(() => {
    const initial = intent.workspaceId
      ? workspaces.find((w) => w.id === intent.workspaceId)
      : !partial && workspaces.length === 1 ? workspaces[0] : undefined
    return initial && sourceFor(op, initial, current)
  })
  const workspace = workspaces.find((w) => w.id === source?.workspaceId)
  const [resume, setResume] = useState(false)
  const [scan, setScan] = useState<Response>()
  const [revision, refresh] = useState(0)
  const [query, search] = useState('')
  const [picked, pick] = useState<Recent>()
  const [expired, expire] = useState(false)
  const folder = resume && session && workspace?.id
  useEffect(() => {
    if (!folder) return
    let cancelled = false
    let expiry: number | undefined
    const timer = window.setTimeout(async () => {
      deferScan()
      expiry = window.setTimeout(() => expire(true), RECENT_TTL_MS)
      const result = await client.request({ op: 'session.list', workspaceId: folder, forSplit: true })
      deferScan()
      if (!cancelled) setScan(result)
    }, scanDelay())
    return () => {
      cancelled = true
      clearTimeout(timer)
      clearTimeout(expiry)
    }
  }, [client, folder, revision])
  function resetList() {
    setScan(undefined)
    pick(undefined)
    expire(false)
    search('')
    setDelivery(undefined)
  }
  const [name, setName] = useState('')
  const agents = launch ?? legacy
  const [agent, setAgent] = useState(agents[0]?.agent)
  const selected = agents.find((a) => a.agent === agent)
  // Undefined uses the workspace setting. A refused pool requires a new
  // explicit choice, so it must not fall back to that setting silently.
  const [account, setAccount] = useState<string | null | undefined>(session ? undefined : selected?.accounts[0]?.id)
  const pools = selected?.pools?.pools ?? []
  const pool = pools.find(row => row.id === account)
  const [delivery, setDelivery] = useState<'sending' | 'unconfirmed' | 'timeout' | Response>()
  const response = typeof delivery === 'object' ? delivery : undefined
  const created = response?.error ? undefined : response?.created
  const busy = delivery === 'sending' || !!created
  const staleSource = !!source && sourceChanged(source, workspace)
  const matches = scan?.recent?.filter(row => row.name.toLowerCase().includes(query.trim().toLowerCase()))
  const original = (row: Recent) => agents.find(a => a.agent === row.agent)?.accounts.find(a => a.id === row.account)
  const staleAccount = !!pool?.partial || (resume ? !!picked && !original(picked) : (!!agent && !selected) || (!!account && !pool && !selected?.accounts.some((a) => a.id === account)))
  const problem = unavailable(op, workspaces, workspace) ??
    (launch && !agents.length ? 'No agents available. Check the agents on your PC.' : undefined)
  const badName = !session && !!name.trim() && !validWorkspaceName(name)
  const picker = useRef<HTMLSelectElement>(null)
  const refreshList = useRef<HTMLButtonElement>(null)
  const submitButton = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    // A fast refusal can arrive before the browser blurs the disabled
    // submit button. Preserve focus if the user moved to a different control.
    if (!resume || !response?.error) return
    const active = document.activeElement
    if (active === submitButton.current || active === document.body || active === dialog.current)
      refreshList.current?.focus()
  }, [resume, response, dialog])
  const invalidName = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (badName) invalidName.current?.scrollIntoView({ block: 'nearest' })
  }, [badName])
  const disabled = (resume ? !canResume || !picked || expired : account === null || !selected) ||
    busy || !workspace || staleSource || staleAccount || !!problem || badName ||
    (session && !source?.generation) || (!session && !!launch && !account)

  function switchMode() {
    const next = session ? 'workspace.create' : 'session.create'
    resetList()
    setResume(false)
    setOp(next)
    setSource(workspace && sourceFor(next, workspace, current))
    setAccount(session ? selected?.accounts[0]?.id : undefined)
    setDelivery(undefined)
  }
  // The required picker can be scrolled out of view behind a long account list.
  const missing = !workspace && !problem
  function pickWorkspace() {
    picker.current?.scrollIntoView({ block: 'nearest' })
    picker.current?.focus({ preventScroll: true })
    // Browsers without showPicker, or that refuse it, still show the focused field.
    try { picker.current?.showPicker?.() } catch { /* The field is in view. */ }
  }
  function dismiss() {
    close(busy ? 'Request sent. ' + checkWorkspaces : undefined)
  }
  async function submit() {
    if (disabled || !source || !selected || (!resume && account === null)) return
    setDelivery('sending')
    const result = await client.request(resume && picked ? {
      op: 'session.split', workspaceId: source.workspaceId, paneId: source.paneId, generation: source.generation,
      recentId: picked.id, agent: picked.agent, account: picked.account,
    } : {
      op, workspaceId: source.workspaceId, agent: selected.agent,
      ...(session && { paneId: source.paneId, generation: source.generation }),
      // Only launch-aware PCs can precheck the inherited account or pool.
      ...(pool ? { pool: pool.id, poolRevision: pool.revision }
        : launch && { account: session ? account ?? WORKSPACE_ACCOUNT : account ?? undefined }),
      ...(!session && launch && name.trim() && { text: name.trim() }),
    })
    // Only legacy success can omit the destination and return to Workspaces.
    const confirmed = result.created ? newDestination(source, rows, result.created) : !launch
    if (result.error && resume) expire(true)
    else if (pool && result.error) setAccount(null)
    setDelivery(result.error || confirmed ? result : 'unconfirmed')
  }

  // Only a still-mounted dialog can navigate. A late reply after dismissal,
  // revocation or a generation change must not take over a different view.
  useLayoutEffect(() => {
    if (staleSource || staleAccount) {
      const reason = staleSource ? 'Workspace changed.' : 'Accounts changed.'
      close(reason + (busy ? ' ' + checkWorkspaces : ' Check your choices and try again.'))
    } else if (delivery === 'unconfirmed') {
      close(checkWorkspaces)
    } else if (delivery === 'timeout') {
      close('Created on your PC. Check Workspaces for the new session.')
    } else if (response && !response.error) {
      if (!created) {
        close(response.note ?? 'Created on your PC. Open the new session from Workspaces.', source?.workspaceId)
        return
      }
      const target = rows.find((w) => !w.saved && w.id === created.workspaceId)
      const pane = target?.panes.find((p) => p.id === created.paneId)
      if (pane?.generation && pane.agent === (picked?.agent ?? agent)) open(created)
    }
  }, [rows, agent, picked, source, busy, delivery, response, created, staleSource, staleAccount, open, close])
  useEffect(() => {
    if (!created) return
    const timeout = window.setTimeout(() => setDelivery('timeout'), 10000)
    return () => clearTimeout(timeout)
  }, [created])

  const sourceLabel = session ? 'Workspace' : 'Source workspace'
  return (
    <dialog className="remote-dialog create-dialog" ref={dialog} aria-labelledby="create-title" aria-describedby="create-description"
      onCancel={(event) => { event.preventDefault(); dismiss() }}>
      <div className="create-heading">
        <span className={'create-mark' + (session ? '' : ' new-workspace')}><Icon size={21} aria-hidden="true" /></span>
        <div>
          <h2 id="create-title" tabIndex={-1}>{session ? 'New session' : 'New workspace'}</h2>
          <p id="create-description">
            {workspace
              ? (session ? 'Add a pane to ' : 'Use the folder from ') + labelFor(workspace, workspaces)
              : session ? 'Choose an open workspace' : 'Use a workspace’s folder'}
          </p>
        </div>
        <button aria-label="Close dialog" onClick={dismiss}><X size={20} aria-hidden="true" /></button>
      </div>
      <div className="create-fields">
        {!workspaces.length ? <p role="alert">{problem}</p> : <>
          <div className="create-source">
            <div className="create-label">
              {sourceLabel}
              {!workspace && <small>Required</small>}
              {intent.fromChat && (
                <button disabled={busy} onClick={switchMode}>
                  {session ? <FolderPlus size={16} aria-hidden="true" /> : <MessageSquarePlus size={16} aria-hidden="true" />}
                  {session ? 'New workspace' : 'New session'}
                </button>
              )}
            </div>
            <div className="workspace-picker">
              <Folder aria-hidden="true" size={18} />
              <span aria-hidden="true">{workspace ? labelFor(workspace, workspaces) : 'Choose a workspace'}</span>
              <ChevronDown aria-hidden="true" size={18} />
              <select ref={picker} required aria-label={sourceLabel} value={workspace?.id ?? ''} disabled={busy || !workspaces.length}
                onChange={(e) => {
                  const row = workspaces.find((w) => w.id === e.target.value)
                  resetList()
                  setSource(row && sourceFor(op, row, current))
                  setDelivery(undefined)
                }}>
                <option value="" disabled>Choose a workspace</option>
                {workspaces.map((w) => <option key={w.id} value={w.id}>{labelFor(w, workspaces)}</option>)}
              </select>
            </div>
          </div>
          {!session && launch && (
            <label className="create-name">
              <span className="create-label">Workspace name <small>Optional</small></span>
              <input aria-label="Workspace name" value={name} onChange={(e) => setName(e.target.value)}
                placeholder="Automatic name" maxLength={MAX_WORKSPACE_NAME_LENGTH} autoComplete="off"
                disabled={busy} enterKeyHint="done" aria-invalid={badName} aria-describedby={badName ? 'name-error' : undefined} />
              {badName && <small id="name-error" ref={invalidName} role="alert">Use a display name without paths or special characters.</small>}
            </label>
          )}
          {session && launch && canResume && (
            <div className="create-agents" role="group" aria-label="Conversation">
              <button disabled={busy} aria-pressed={!resume} onClick={() => { resetList(); setResume(false) }}>Start fresh</button>
              <button disabled={busy} aria-pressed={resume} onClick={() => {
                if (!resume) { resetList(); setResume(true) }
              }}>Resume existing</button>
            </div>
          )}
          {resume && workspace && (
            <div className="create-accounts" role="group" aria-label="Recent sessions">
              <div className="create-label">Recent sessions
                <button ref={refreshList} disabled={busy || !scan} onClick={() => { resetList(); refresh(n => n + 1) }}>Refresh</button>
              </div>
              {!scan ? <small role="status">Looking for sessions…</small>
                : scan.error || !matches ? <small role="alert">Could not load sessions. Refresh to try again.</small>
                : <>
                  {!!scan.recent?.length && !scan.recent.some(original) &&
                    <small role="alert">No matching accounts available. Check the desktop version and profiles on your PC.</small>}
                  {scan.note && <small>{scan.note}</small>}
                  {expired && !busy && <small role="alert">Refresh the list before resuming.</small>}
                  {!scan.recent?.length ? <small>No inactive sessions found for this folder and its open profiles.</small>
                    : <label className="create-name">
                      <input type="search" aria-label="Search recent sessions" placeholder="Search recent sessions"
                        value={query} disabled={busy} onChange={event => { search(event.target.value); pick(undefined) }} />
                    </label>}
                  {!!scan.recent?.length && !matches.length && <small>No matching sessions.</small>}
                  {matches.map(row => {
                    const profile = original(row)
                    return <button key={row.id} disabled={busy || expired || !profile} aria-pressed={picked?.id === row.id}
                      onClick={() => pick(row)}>
                      <AgentIcon agent={row.agent} />
                      <span>{row.name}<small className="pool-summary">{agentName(row.agent)} · {profile?.name ?? 'Account unavailable'} · {new Date(row.updatedAtMs).toLocaleString()}</small></span>
                      {picked?.id === row.id && <Check size={17} aria-hidden="true" />}
                    </button>
                  })}
                </>}
            </div>
          )}
          {!resume && agents.length > 0 && (
            <div className="create-agents" role="group" aria-label="Agent">
              <span className="create-label">Agent</span>
              {agents.map((a) => (
                <button key={a.agent} disabled={busy} aria-pressed={a.agent === agent}
                  onClick={() => {
                    if (agent !== a.agent) {
                      setAgent(a.agent)
                      setAccount(session ? undefined : a.accounts[0]?.id)
                      setDelivery(undefined)
                    }
                  }}>
                  <AgentIcon agent={a.agent} />{agentName(a.agent)}
                </button>
              ))}
            </div>
          )}
          {!resume && launch && selected && (
            <Accounts usageAvailable={selected.usageAvailable} accounts={selected.accounts} pools={pools} session={session} value={account} busy={busy}
              select={(id) => { setAccount(id); setDelivery(undefined) }} />
          )}
          {!launch && <small>Your PC will choose the account.</small>}
        </>}
      </div>
      <div className="create-actions">
        {!busy && !!workspaces.length && (problem || response?.error) && <p role="alert">{problem ?? response?.error}</p>}
        {!resume && account === null && <small>Choose an account or pool to try again.</small>}
        <button onClick={dismiss}>{busy ? 'Close' : 'Cancel'}</button>
        <button ref={submitButton} className="primary" aria-live="polite" disabled={!missing && disabled}
          onClick={() => missing ? pickWorkspace() : void submit()}>
          {missing ? 'Choose a workspace' : created ? 'Opening session…' : busy ? 'Creating…' : resume ? 'Resume in new pane' : session ? 'Start session' : 'Create workspace'}
        </button>
      </div>
    </dialog>
  )
}
