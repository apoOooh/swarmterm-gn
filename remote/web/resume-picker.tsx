import { Fragment, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { Check } from 'lucide-react'
import {
  MAX_RESUME_SEARCH, type LaunchAgent, type Recent, type ResumeQuery, type Workspace,
} from '../../src/remote/protocol'
import { AgentIcon, agentName } from './agent'
import type { Client } from './client'
import { labelFor } from './create'
import { useResumeScan } from './resume-scan'

export type ResumeChoice = { row: Recent; account?: string; confirmed?: boolean }

type Props = {
  client: Client
  catalog: boolean
  workspaceId: string
  rows: Workspace[]
  agents: LaunchAgent[]
  busy: boolean
  expired: boolean
  expire: (expired: boolean) => void
  reset: () => void
  refreshList: RefObject<HTMLButtonElement | null>
  picked?: ResumeChoice
  pick: (choice?: ResumeChoice) => void
  open: (destination: NonNullable<Recent['open']>) => void
}

function profiles(agent: LaunchAgent) {
  return agent.accounts.map(account => ({ id: account.id, label: labelFor(account, agent.accounts) }))
}

export function resumeAccounts(row: Recent, agents: LaunchAgent[]) {
  const agent = agents.find(a => a.agent === row.agent)
  if (!agent) return []
  const options = profiles(agent).map(profile => ({
    ...profile, direct: row.account === profile.id || !!row.accounts?.includes(profile.id),
  }))
  // A removed source invalidates the entire offer, even for another destination.
  if ((row.account && !options.some(p => p.id === row.account)) ||
      row.accounts?.some(id => !options.some(p => p.id === id))) return []
  return options.filter(p => p.direct || (row.account && row.transferable))
}

function LaunchAccount({ choice, pick, profiles, disabled }: {
  choice: ResumeChoice
  pick: Props['pick']
  profiles: ReturnType<typeof resumeAccounts>
  disabled: boolean
}) {
  const { row, account, confirmed } = choice
  const selected = profiles.find(p => p.id === account)
  const field = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    field.current?.scrollIntoView({ block: 'nearest' })
  }, [account])
  return <div ref={field} className="resume-account">
    <label>Launch account
      <select value={account ?? ''} disabled={disabled}
        onChange={event => pick({ row, account: event.target.value })}>
        {!row.account && <option value="" disabled>Choose an account</option>}
        {profiles.map(p => <option key={p.id} value={p.id}>
          {p.label}{p.id === row.account ? ' (original)' : !p.direct ? ' (transfer)' : ''}
        </option>)}
      </select>
    </label>
    {selected && account !== row.account && <label className="resume-confirm">
      <input type="checkbox" checked={!!confirmed} disabled={disabled}
        onChange={event => pick({ row, account, confirmed: event.target.checked })} />
      {selected.direct ? 'Confirm resuming with ' : 'Confirm transferring this conversation to '}
      {selected.label}. Conversation history may be shared with this account.
    </label>}
  </div>
}

export function ResumePicker({
  client, catalog, workspaceId, agents, rows, busy, expired, expire, reset, refreshList, picked, pick, open,
}: Props) {
  const [filters, setFilters] = useState<ResumeQuery>({})
  const { result, load, loading, starting, pause, pausing } = useResumeScan(client, workspaceId, catalog, expire)
  function change(query: ResumeQuery, typing = false) {
    pick(undefined)
    setFilters(query)
    if (catalog) load({ query, typing })
  }
  const { agent, account, search } = filters
  const options = agents.filter(a => !agent || a.agent === agent).flatMap(a =>
    profiles(a).map(p => ({ ...p, label: agent ? p.label : p.label + ' · ' + agentName(a.agent) })))
  const stale = (!!agent && !agents.some(a => a.agent === agent)) || (!!account && !options.some(p => p.id === account))
  const matches = catalog ? result?.recent :
    result?.recent?.filter(row => row.name.toLowerCase().includes(search?.trim().toLowerCase() ?? ''))
  const progress = result?.resumeProgress
  const disabled = busy || expired || stale
  const locked = busy || expired || starting

  return <div className="create-accounts" role="group" aria-label="Recent sessions">
    <div className="create-label">Recent sessions
      <button ref={refreshList} disabled={busy || loading} onClick={() => {
        reset()
        if (stale) setFilters({})
        load({ query: { ...(!stale && filters), refresh: true } })
      }}>Refresh</button>
    </div>
    {catalog ? <div className="resume-filters">
      <select aria-label="Filter by agent" value={agent ?? ''} disabled={locked}
        onChange={event => change({ agent: event.target.value || undefined, search })}>
        <option value="">All agents</option>
        {agents.map(a => <option key={a.agent} value={a.agent}>{agentName(a.agent)}</option>)}
      </select>
      <select aria-label="Filter by account" value={account ?? ''} disabled={locked}
        onChange={event => change({ ...filters, account: event.target.value || undefined })}>
        <option value="">All accounts</option>
        {options.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
      </select>
    </div> : <small>This PC lists up to 40 inactive sessions from up to four open profiles. Search covers only this list.</small>}
    {(catalog || !!result?.recent?.length) && <label className="create-name">
      <input type="search" aria-label="Search recent sessions" placeholder="Search recent sessions"
        value={search ?? ''} disabled={locked} maxLength={MAX_RESUME_SEARCH} autoComplete="off"
        onChange={event => change({ ...filters, search: event.target.value.replace(/[\p{Cc}\p{Cs}]/gu, ' ') || undefined }, true)} />
    </label>}
    {stale ? <small role="alert">Accounts changed. Refresh the list.</small>
      : expired && !busy && <small role="alert">Refresh the list before resuming.</small>}
    {loading && <small role="status">Looking for sessions…</small>}
    {progress && <small role="status">{progress.scanned} scanned · {progress.skipped} skipped
      {!progress.complete && ' · More to check'}</small>}
    {result?.note && <small>{result.note}</small>}
    {result?.error || (result && !matches)
      ? <small role="alert">{result?.error ?? 'Could not load sessions.'} Refresh to try again.</small>
      : <>
        {matches && !matches.length && !progress?.cursor && <small>No matching sessions.</small>}
        {matches?.map(row => {
          const destinations = resumeAccounts(row, agents)
          const members = destinations.filter(p => p.direct)
          const owner = destinations.find(p => p.id === row.account)
          const active = row.open
          const available = active && rows.some(w => !w.saved && w.id === active.workspaceId &&
            w.panes.some(p => p.id === active.paneId && p.agent === row.agent && p.generation === active.generation))
          const issue = row.unavailable || (active ? !available && 'Pane changed. Refresh the list.'
            : !members.length && 'Account unavailable')
          const selected = picked?.row.id === row.id
          return <Fragment key={row.id}>
            <button disabled={disabled || loading || !!issue} aria-pressed={active ? undefined : selected}
              onClick={() => active ? open(active) : pick({ row, account: row.account })}>
              <AgentIcon agent={row.agent} />
              <span>{row.name}
                <small className="pool-summary">
                  {agentName(row.agent)} · {new Date(row.updatedAtMs).toLocaleString()}
                </small>
                {!!members.length && <small className="pool-summary">
                  {row.shared && 'Shared · '}
                  {members.map(p => p.label + (members.length > 1 && p === owner ? ' (original)' : '')).join(', ')}
                  {!owner && ' · Owner unknown'}
                </small>}
                {issue ? <small className="pool-summary">{issue}</small> : active && <strong>Go to pane</strong>}
              </span>
              {selected && <Check size={17} aria-hidden="true" />}
            </button>
            {selected && picked && (!owner || destinations.length > 1) &&
              <LaunchAccount choice={picked} pick={pick} profiles={destinations} disabled={disabled} />}
          </Fragment>
        })}
        {progress?.cursor && (loading
          ? <button className="resume-more" disabled={pausing} onClick={pause}>{pausing ? 'Pausing…' : 'Pause'}</button>
          : <button className="resume-more" disabled={disabled} onClick={() => {
            pick(undefined)
            load({ query: { ...filters, cursor: progress.cursor } })
          }}>Load more</button>)}
      </>}
  </div>
}
