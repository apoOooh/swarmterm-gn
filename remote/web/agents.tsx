import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronRight, RefreshCw, Users, X, Search } from 'lucide-react'
import type { AgentNode, Pane, Response } from '../../src/remote/protocol'
import { noAnswer, type Client } from './client'
import { useDialog } from './dialog'
import { Thread, useHistory } from './thread'
import { matchesAgent, type AgentChoices } from './activity-rows'
import { agentElapsed } from './activity'
import './agents.css'

type Select = (id?: string) => void
type Props = {
  client: Client
  workspace: string
  pane: Pane
  branch?: string
  busy: boolean
  select: Select
  onTree: (tree?: AgentChoices) => void
}

function status(agent: AgentNode, now: number) {
  const label = agent.state[0].toUpperCase() + agent.state.slice(1)
  const elapsed = agentElapsed(agent, now)
  const started = !elapsed && agent.startedAt && agent.startedAt > 0 && agent.startedAt <= now
    ? 'Started ' + new Date(agent.startedAt).toLocaleString() : undefined
  return [label, elapsed ?? started].filter(Boolean).join(' · ')
}

function path(list: AgentNode[], branch?: string) {
  const parents: AgentNode[] = []
  const seen = new Set<string>()
  while (branch && !seen.has(branch)) {
    seen.add(branch)
    const agent = list.find(a => a.id === branch)
    if (!agent) break
    parents.unshift(agent)
    branch = agent.parent
  }
  return parents
}

function AgentList({ trigger, choices, agents, partial, busy, refreshing, error, refresh, close, select }: {
  trigger: HTMLButtonElement
  choices?: string
  agents: AgentNode[]
  partial?: boolean
  busy: boolean
  refreshing: boolean
  error: boolean
  refresh: () => void
  close: () => void
  select: Select
}) {
  const dialog = useDialog(trigger, 'h2')
  const [showCompleted, toggleCompleted] = useState(!!choices)
  const [query, search] = useState('')
  const [now, tick] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const visible = showCompleted ? agents : agents.filter(a => a.state !== 'completed')
  const names = new Map(agents.map(a => [a.id, a.title]))
  const entries = visible.filter(a => [a.title, a.role, a.model, a.effort, a.state]
    .join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  return <dialog className="remote-dialog agent-list" ref={dialog} aria-label="Agents" onCancel={close}>
    <div className="agent-heading">
      <h2 tabIndex={-1}>Agents</h2>
      <button aria-label="Refresh agents" onClick={refresh} disabled={refreshing}><RefreshCw size={17} /></button>
      <button aria-label="Close agents" onClick={close}><X size={20} /></button>
    </div>
    <input type="search" aria-label="Search agents" placeholder="Search agents" value={query}
      onChange={e => search(e.target.value)} />
    <button type="button" className="agent-completed" role="switch" aria-checked={showCompleted}
      onClick={() => toggleCompleted(value => !value)}>
      Show completed<span aria-hidden="true" />
    </button>
    {partial && <small>Some agents may be missing.</small>}
    {error && <small role="alert">Could not refresh agents.</small>}
    <div className="agent-rows">
      {!entries.length && <p>{!agents.length ? 'No agents yet.' : !visible.length ? 'All agents completed.' : 'No matching agents.'}</p>}
      {entries.map(a => <button key={a.id} aria-label={a.title} aria-describedby={'agent-' + a.id}
        data-nested={a.parent && names.has(a.parent) || undefined}
        disabled={busy || error} onClick={() => { close(); select(a.id) }}>
        <strong dir="auto">{a.title}</strong>
        <span id={'agent-' + a.id}>
          {a.parent && names.has(a.parent) && <small>Under {names.get(a.parent)}</small>}
          <small>{[a.role, a.model, a.effort].filter(Boolean).join(' · ')}</small>
          <small data-state={a.state}>{status(a, now)}</small>
        </span>
        <ChevronRight size={17} aria-hidden="true" />
      </button>)}
    </div>
  </dialog>
}

// Mount per pane generation and branch. Child reads never inherit the parent
// composer, media registry or tool requests, including during a failed read.
type Reading = ReturnType<ReturnType<typeof useHistory>['snapshot']>
export function Agents(props: Props) {
  const cache = useRef(new Map<string, Reading>())
  return <Reader key={props.branch ?? 'root'} {...props} cache={cache.current} />
}

function Reader({ client, workspace, pane, branch, busy, select, onTree, cache }: Props & { cache: Map<string, Reading> }) {
  const [reply, update] = useState<Response>()
  const [menu, show] = useState<{ trigger: HTMLButtonElement; choices?: string }>()
  const trigger = menu?.trigger
  const [refreshing, loading] = useState(false)
  const [timedOut, timeout] = useState(false)
  const [revision, retry] = useState(0)
  const refresh = () => retry(n => n + 1)
  const request = (before?: string) => client.request({
    op: 'agent.tree', workspaceId: workspace, paneId: pane.id, generation: pane.generation, branch, before,
  })
  const history = useHistory(read => read.op === 'thread.get' ? request(read.before) :
    Promise.resolve({ id: '', error: 'Details unavailable.' }), true)
  const { dispatch } = history
  const snapshot = useRef(history.snapshot)
  const verified = useRef(false)
  useLayoutEffect(() => { snapshot.current = history.snapshot })
  useLayoutEffect(() => () => {
    if (!branch || !verified.current) return
    cache.delete(branch)
    cache.set(branch, snapshot.current())
    if (cache.size > 4) cache.delete(cache.keys().next().value!)
  }, [branch, cache])
  const wake = useRef<() => void>(undefined)
  useEffect(() => { wake.current?.() }, [pane.agentRevision])
  const allowed = !!(pane.agentTree && pane.generation && pane.history)
  useEffect(() => {
    if (!allowed) return
    let cancelled = false, pending = false, queued = false
    let timer: number
    async function poll() {
      clearTimeout(timer)
      if (document.hidden || cancelled) return
      if (pending) { queued = true; return }
      queued = false
      loading(true)
      pending = true
      const result = await request()
      if (cancelled) return
      pending = false
      loading(false)
      // A transport timeout says nothing about authorization. Keep a verified
      // page visible only for this branch and generation. Drop it on refusal.
      const missed = result.error === noAnswer || result.error === 'Please wait a moment before opening another agent.'
      timeout(missed)
      if (!missed) {
        update(result)
        if (branch) {
          if (!result.error && result.page && result.agents?.some(a => a.id === branch)) {
            const prior = cache.get(branch)
            if (!verified.current && prior && result.page.found) history.restore(prior)
            if (!result.page.found) dispatch({ type: 'reset' })
            verified.current = true
            dispatch({ type: 'watch', page: result.page })
          } else {
            verified.current = false
            cache.delete(branch)
            dispatch({ type: 'reset' })
          }
        }
      }
      // Keep the slow fallback for older desktops and missed filesystem changes.
      timer = window.setTimeout(poll, queued ? 0 : 10000)
    }
    wake.current = poll
    void poll()
    document.addEventListener('visibilitychange', poll)
    return () => {
      cancelled = true
      wake.current = undefined
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', poll)
    }
  }, [client, workspace, pane.id, pane.generation, branch, revision, allowed, dispatch])
  const all = reply?.agents ?? []
  const nodes = branch ? all.filter(a => a.parent === branch) : all
  const count = nodes.filter(a => a.state !== 'completed').length
  const pill = count ? `Agents (${count})` : nodes.length ? 'Agents (0 active)' : 'Agents'
  const ancestors = path(all, branch)
  const current = useRef<HTMLSpanElement>(null)
  useEffect(() => { current.current?.scrollIntoView({ inline: 'nearest', block: 'nearest' }) }, [ancestors.length])
  const error = !allowed || timedOut && !reply || !!reply && (!reply.agents || !!reply.error ||
    !!branch && (!reply.page || !ancestors.length))
  useLayoutEffect(() => {
    if (error || !reply?.agents) return
    onTree({ nodes: reply.agents, choose: (trigger, choices) => show({ trigger, choices }) })
    return () => onTree()
  }, [reply, error, onTree])
  if (!branch && (!allowed || !nodes.length && !trigger && !reply?.partial)) return null
  return <>
    {branch && <div className="agent-bar">
      <nav aria-label="Agent breadcrumb">
        <button disabled={busy} onClick={() => select()}>Main chat</button>
        <span className="agent-path">
          {ancestors.map(a => <span className="agent-step" key={a.id}>
            <ChevronRight size={15} aria-hidden="true" />
            {a.id === branch ? <span ref={current} aria-current="page" title={a.title}>{a.title}</span> :
              <button disabled={busy} onClick={() => select(a.id)}>{a.title}</button>}
          </span>)}
        </span>
      </nav>
      {reply && !error && <button className="agent-pill" aria-label="Search in chat" onClick={()=>history.search(true)}><Search size={17}/></button>}
      {!!(nodes.length || trigger || reply?.partial) &&
        <button className="agent-pill" aria-label={pill} aria-haspopup="dialog" disabled={busy} onClick={e => show({ trigger: e.currentTarget })}>
          <Users size={16} aria-hidden="true" />
          <span className="agent-label">{pill}</span>
          <span className="agent-count">{count}</span>
        </button>}
    </div>}
    {branch && timedOut && !error && <div className="session-notices">
      <span role="status">Showing the last agent conversation received.</span>
      <button disabled={refreshing} onClick={refresh}>Retry</button>
    </div>}
    {trigger && <AgentList {...{ trigger, busy, refreshing, refresh, select }} error={error || timedOut} partial={reply?.partial}
      choices={menu?.choices} agents={menu?.choices ? nodes.filter(a => matchesAgent(a, branch, pane.agent, menu.choices!)) : nodes}
      close={() => show(undefined)} />}
    {branch && (error ? <div className="agent-error">
      <small>Main chat · {pane.name}</small>
      <p role="alert">Agent conversation unavailable.</p>
      {allowed && <button disabled={refreshing} onClick={refresh}>Retry</button>}
    </div> : reply ? <Thread history={history} agent={pane.agent} /> : <p role="status">Reading agent…</p>)}
  </>
}
