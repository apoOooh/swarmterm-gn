import { memo } from 'react'
import {
  ArrowDownLeft, ArrowUpRight, ChevronDown, CircleCheck, CircleStop, Clock3,
  GitFork, Play, TriangleAlert, Wrench,
} from 'lucide-react'
import { anonymousResult, MAX_PREVIEW_NAMES, sameEvent, sameRun, type Item, type Subagent, type ToolRun } from './activity'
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

export const SubagentEvent = memo(function SubagentEvent({ id, event }: { id: string; event: Subagent }) {
  const [label, Icon] = Object.hasOwn(states, event.state) ? states[event.state] : ['Updated', GitFork] as const
  return (
    <div className="subagent-event" data-state={event.state} data-message={id}>
      <span className="subagent-icon"><GitFork aria-hidden="true" size={18} /></span>
      <div>
        <div className="subagent-meta">
          <span>{event.action === 'followup' ? 'Subagent follow-up' : 'Subagent'}</span>
          <span><Icon aria-hidden="true" size={14} />{label}</span>
        </div>
        {event.name && <bdi>{event.name}</bdi>}
      </div>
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
