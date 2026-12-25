import type { AgentNode } from '../../src/remote/protocol'
import { createContext, memo, useContext, useSyncExternalStore } from 'react'
import {
  ArrowDownLeft, ArrowUpRight, ChevronDown, ChevronRight, CircleCheck, CircleStop, Clock3,
  GitFork, Play, TriangleAlert, Wrench,
} from 'lucide-react'
import { agentMetadata, anonymousResult, MAX_PREVIEW_NAMES, sameEvent, sameRun, type Item, type Subagent, type ToolRun } from './activity'
import { ToolEntry } from './tool-entry'
import './activity.css'

const states = {
  requested: ['Requested', ArrowUpRight],
  started: ['Started', Play],
  waiting: ['Waiting for background work', Clock3],
  completed: ['Completed', CircleCheck],
  failed: ['Failed', TriangleAlert],
  stopped: ['Stopped', CircleStop],
} as const

export type AgentChoices = {
  nodes: AgentNode[]
  choose: (trigger: HTMLButtonElement, name?: string) => void
}

export const AgentLinks = createContext<{
  tree?: AgentChoices
  branch?: string
  agent: string
  busy: boolean
  select: (id: string) => void
} | undefined>(undefined)

export function matchesAgent(node: AgentNode, branch: string | undefined, agent: string, name: string) {
    if (!/^[a-f0-9]{64}$/.test(node.id) || node.parent !== branch) return false
    if (node.title === name) return true
    // Codex can label the same child by task name or nickname.
    const parts = agent === 'codex' && /^([\p{L}\p{N}_-]+) \(([^()]+)\)$/u.exec(node.title)
    return parts && (parts[1] === name || parts[2] === name)
}

// A long chat may have many events for one agent. Share a clock between
// live cards and stop it as soon as the last timed agent leaves the view.
const listeners = new Set<() => void>()
let timer: number
function onTick(update: () => void) {
  if (!listeners.size) timer = window.setInterval(() => listeners.forEach(fn => fn()), 1000)
  listeners.add(update)
  return () => {
    listeners.delete(update)
    if (!listeners.size) clearInterval(timer)
  }
}
const fixed = () => () => {}

export const SubagentEvent = memo(function SubagentEvent({ id, event }: { id: string; event: Subagent }) {
  const links = useContext(AgentLinks)
  const name = event.name?.trim()
  const matches = name && links?.tree ? links.tree.nodes.filter(node =>
    matchesAgent(node, links.branch, links.agent, name)) : []
  const child = matches.length === 1 ? matches[0] : undefined
  const live = child?.state === 'running' && !!child.startedAt && child.endedAt === undefined
  const metadata = useSyncExternalStore(live ? onTick : fixed, () => child ? agentMetadata(child, Date.now()) : '')
  const [label, Icon] = Object.hasOwn(states, event.state) ? states[event.state] : ['Updated', GitFork] as const
  const finished = child?.state === 'completed' || child?.state === 'failed'
  return (
    <div className="subagent-event" data-state={event.state} data-message={id}>
      <span className="subagent-icon"><GitFork aria-hidden="true" size={18} /></span>
      <div>
        <div className="subagent-meta">
          <span>{event.action === 'followup' ? 'Subagent follow-up' : 'Subagent'}</span>
          <span><Icon aria-hidden="true" size={14} />{finished && event.state === 'waiting' ? 'Waited for background work' : label}</span>
        </div>
        {event.name && <bdi>{event.name}</bdi>}
        {metadata && <small className="subagent-settings" dir="auto">{metadata}</small>}
      </div>
      {links && name && matches.length > 0 && <button className="open-agent"
        aria-label={(matches.length === 1 ? 'Open agent ' : 'Choose agent ') + event.name}
        aria-description={metadata || undefined}
        aria-haspopup={matches.length > 1 ? 'dialog' : undefined}
        disabled={links.busy} onClick={e => child ? links.select(child.id) : links.tree?.choose(e.currentTarget, name)}>
        <ChevronRight size={18} aria-hidden="true" />
      </button>}
    </div>
  )
}, (previous, next) => previous.id === next.id && sameEvent(previous.event, next.event))

export type ToggleTools = (el: HTMLDetailsElement, run: ToolRun) => void

function count(n: number, label: string) {
  return n + ' ' + label + (n === 1 ? '' : 's')
}

function title({ calls, errors, results, items }: ToolRun) {
  if (calls) return count(calls, 'tool call')
  if (results + errors === items.length) return count(items.length, 'tool result')
  return count(items.length, 'tool event')
}

export const ToolGroup = memo(function ToolGroup({ run, toggle }: {
  run: ToolRun; toggle: ToggleTools
}) {
  const { names, errors, open } = run
  const preview = [...names].slice(0, MAX_PREVIEW_NAMES).join(' · ') + (names.size > MAX_PREVIEW_NAMES ? ' …' : '')
  return (
    <details className="tool-group" data-message={run.key} open={open} onToggle={(e) => {
      if (e.currentTarget.open !== open) toggle(e.currentTarget, run)
    }}>
      <summary>
        <Wrench aria-hidden="true" size={17} />
        <span className="tool-label">
          <span className="tool-counts">
            {title(run)}
            {errors > 0 && <span className="tool-errors">
              <TriangleAlert aria-hidden="true" size={14} />{count(errors, 'error')}
            </span>}
          </span>
          {preview && <span className="tool-preview">{preview}</span>}
        </span>
        <ChevronDown aria-hidden="true" size={18} />
      </summary>
      {open && <ToolList items={run.items} />}
    </details>
  )
}, (previous, next) => previous.toggle === next.toggle && sameRun(previous.run, next.run))

function ToolList({ items }: { items: ToolRun['items'] }) {
  // The wire has no call IDs. Summarize anonymous receipts once, without
  // implying which call succeeded. Errors always keep their place in the list.
  // An opened call shows its own result, so receipts need a row of their
  // own only when the calls themselves are in an earlier group.
  const orphans = !items.some((item) => item.action === 'call')
  const receipt = (item: Item) => anonymousResult(item) && !(orphans && item.detail)
  const receipts = items.filter(receipt)
  return (
    <ol role="list">
      {items.map((item) => {
        if (receipt(item)) return null
        if (item.detail) return <ToolEntry key={item.key} item={item} />
        const { key, action, label } = item
        const Icon = action === 'error' ? TriangleAlert : action === 'result' ? ArrowDownLeft : ArrowUpRight
        return (
          <li key={key} data-tool={key} data-action={action}>
            <Icon aria-hidden="true" size={15} />
            {action === 'literal' ? <pre>{label}</pre> : (
              <span>
                {action === 'error' && 'Tool error '}
                {action === 'result' && 'Tool result '}
                <bdi>{label || (action === 'call' && 'Tool call')}</bdi>
              </span>
            )}
          </li>
        )
      })}
      {receipts.length > 0 && (
        <li data-action="result" data-tool={receipts[0].key} data-receipts="">
          <ArrowDownLeft aria-hidden="true" size={15} />{count(receipts.length, 'result')} returned
        </li>
      )}
    </ol>
  )
}
