import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Folder, FolderPlus, MessageSquarePlus, UserRound, X } from 'lucide-react'
import {
  MAX_WORKSPACE_NAME_LENGTH, WORKSPACE_ACCOUNT, validWorkspaceName,
  type LaunchAgent, type Response, type Workspace,
} from '../../src/remote/protocol'
import { AgentIcon, agentName } from './agent'
import type { Client } from './client'
import { newDestination, sourceChanged, sourceFor, unavailable, type CreateIntent } from './create'
import './create-dialog.css'

type Props = {
  intent: CreateIntent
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

function useDialog(trigger: HTMLButtonElement) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    // On iOS the keyboard can both shrink and pan the visible area without
    // moving a fixed dialog or changing media queries.
    const viewport = window.visualViewport
    function fit() {
      if (!viewport) return
      dialog.style.setProperty('--view-top', viewport.offsetTop + 'px')
      dialog.style.setProperty('--view-left', viewport.offsetLeft + 'px')
      dialog.style.setProperty('--view-width', viewport.width + 'px')
      dialog.style.setProperty('--view-height', viewport.height + 'px')
      dialog.querySelector('input:focus')?.scrollIntoView({ block: 'nearest' })
    }
    fit()
    dialog.showModal()
    dialog.querySelector('h2')?.focus({ preventScroll: true })
    viewport?.addEventListener('resize', fit)
    viewport?.addEventListener('scroll', fit)
    return () => {
      viewport?.removeEventListener('resize', fit)
      viewport?.removeEventListener('scroll', fit)
      dialog.close()
      // Touch activation doesn't always put focus on the invoking button.
      if (trigger.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [trigger])
  return ref
}

function labelFor(row: { name: string }, rows: { name: string }[]) {
  const duplicate = rows.some((other) => other !== row && row.name === other.name)
  return duplicate ? row.name + ' · ' + (rows.indexOf(row) + 1) : row.name
}

function Accounts({ accounts, session, value, select, busy }: {
  accounts: LaunchAgent['accounts']
  session: boolean
  value?: string
  select: (account?: string) => void
  busy: boolean
}) {
  const options = session ? [{ name: 'Workspace setting', id: undefined }, ...accounts] : accounts
  return (
    <div role="group" aria-label="Account" className="create-accounts">
      <span className="create-label">Account</span>
      {options.map((option) => {
        const Icon = option.id ? UserRound : Folder
        const selected = value === option.id
        return (
          <button key={option.id ?? 'workspace'} aria-pressed={selected} disabled={busy}
            onClick={() => select(option.id)}>
            <Icon size={16} aria-hidden="true" />
            <span>{labelFor(option, options)}</span>
            {selected && <Check size={17} aria-hidden="true" />}
          </button>
        )
      })}
    </div>
  )
}

export function CreateDialog({ intent, client, rows, launch, partial, current, close, open }: Props) {
  const dialog = useDialog(intent.trigger)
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
  const [name, setName] = useState('')
  const agents = launch ?? legacy
  const [agent, setAgent] = useState(agents[0]?.agent)
  const selected = agents.find((a) => a.agent === agent)
  const [account, setAccount] = useState(session ? undefined : selected?.accounts[0]?.id)
  const [delivery, setDelivery] = useState<'sending' | 'unconfirmed' | 'timeout' | Response>()
  const response = typeof delivery === 'object' ? delivery : undefined
  const created = response?.error ? undefined : response?.created
  const busy = delivery === 'sending' || !!created
  const staleSource = !!source && sourceChanged(source, workspace)
  const staleAccount = (!!agent && !selected) || (!!account && !selected?.accounts.some((a) => a.id === account))
  const problem = unavailable(op, workspaces, workspace) ??
    (launch && !agents.length ? 'No agents available. Check the agents on your PC.' : undefined)
  const badName = !session && !!name.trim() && !validWorkspaceName(name)
  const disabled = busy || !workspace || !selected || staleSource || staleAccount || !!problem || badName ||
    (session && !source?.generation) || (!session && !!launch && !account)

  function switchMode() {
    const next = session ? 'workspace.create' : 'session.create'
    setOp(next)
    setSource(workspace && sourceFor(next, workspace, current))
    setAccount(session ? selected?.accounts[0]?.id : undefined)
    setDelivery(undefined)
  }
  function dismiss() {
    close(busy ? 'Request sent. ' + checkWorkspaces : undefined)
  }
  async function submit() {
    if (disabled || !source || !selected) return
    setDelivery('sending')
    const result = await client.request({
      op, workspaceId: source.workspaceId, agent: selected.agent,
      ...(session && { paneId: source.paneId, generation: source.generation }),
      // Only launch-aware PCs can precheck the inherited account or pool.
      ...(launch && { account: session ? account ?? WORKSPACE_ACCOUNT : account }),
      ...(!session && launch && name.trim() && { text: name.trim() }),
    })
    // Only legacy success can omit the destination and return to Workspaces.
    const confirmed = result.created ? newDestination(source, rows, result.created) : !launch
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
      if (pane?.generation && pane.agent === agent) open(created)
    }
  }, [rows, agent, source, busy, delivery, response, created, staleSource, staleAccount, open, close])
  useEffect(() => {
    if (!created) return
    const timeout = window.setTimeout(() => setDelivery('timeout'), 10000)
    return () => clearTimeout(timeout)
  }, [created])

  const sourceLabel = session ? 'Workspace' : 'Source workspace'
  return (
    <dialog className="create-dialog" ref={dialog} aria-labelledby="create-title" aria-describedby="create-description"
      onCancel={(event) => { event.preventDefault(); dismiss() }}>
      <div className="create-heading">
        <span className={'create-mark' + (session ? '' : ' new-workspace')}><Icon size={21} aria-hidden="true" /></span>
        <div>
          <h2 id="create-title" tabIndex={-1}>{session ? 'New session' : 'New workspace'}</h2>
          <p id="create-description">
            {session ? 'Add a pane to an open workspace.' : 'Use the source workspace’s folder.'}
          </p>
        </div>
        <button aria-label="Close dialog" onClick={dismiss}><X size={20} aria-hidden="true" /></button>
      </div>
      <div className="create-fields">
        <div className="create-source">
          <div className="create-label">
            {sourceLabel}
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
            <select aria-label={sourceLabel} value={workspace?.id ?? ''} disabled={busy || !workspaces.length}
              onChange={(e) => {
                const row = workspaces.find((w) => w.id === e.target.value)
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
              disabled={busy} enterKeyHint="done" aria-invalid={badName} />
            {badName && <small role="alert">Use a display name without paths or special characters.</small>}
          </label>
        )}
        {agents.length > 0 && (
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
        {launch && selected && (
          <Accounts accounts={selected.accounts} session={session} value={account} busy={busy}
            select={(id) => { setAccount(id); setDelivery(undefined) }} />
        )}
        {!launch && <small>Your PC will choose the account.</small>}
      </div>
      <div className="create-actions">
        {!busy && (problem || response?.error) && <p role="alert">{problem ?? response?.error}</p>}
        <button onClick={dismiss}>{busy ? 'Close' : 'Cancel'}</button>
        <button className="primary" aria-live="polite" disabled={disabled} onClick={() => void submit()}>
          {created ? 'Opening session…' : busy ? 'Creating…' : session ? 'Start session' : 'Create workspace'}
        </button>
      </div>
    </dialog>
  )
}
