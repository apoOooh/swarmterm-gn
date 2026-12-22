import { memo, type ReactNode } from 'react'
import type { Message } from '../../src/remote/protocol'
import { sameMessage, type timeline } from './activity'
import { SubagentEvent, ToolGroup, type ToggleTools } from './activity-rows'
import { AgentIcon, agentName } from './agent'
import { Answer } from './answer'
import './conversation.css'
import { ReceiptMark, type Receipts } from './receipts'

// Keep a single list of keyed siblings: when a gap closes neither side
// should remount, lose an expanded tool, or invalidate the scroll anchor.
export const Messages = memo(function Messages({ sections, agent, pending, earlier, toggle, receipts }: {
  receipts?: Receipts
  sections: ReturnType<typeof timeline>
  agent: string
  pending: boolean
  earlier: (before: string) => void
  toggle: ToggleTools
}) {
  const rows: ReactNode[] = []
  const acknowledged = new Set(receipts?.map(r => r.matched))
  for (const [index, section] of sections.entries()) {
    const { older } = section
    if (index && older) {
      rows.push(
        <button key={'gap-' + older} className="earlier" disabled={pending} onClick={() => earlier(older)}>
          Load missing messages
        </button>,
      )
    }
    for (const row of section.rows) {
      if (row.kind === 'tools') {
        rows.push(<ToolGroup key={row.key} run={row} toggle={toggle} />)
      } else if (row.kind === 'subagent') {
        rows.push(<SubagentEvent key={row.key} id={row.key} event={row.event} />)
      } else {
        rows.push(<Row key={row.message.key} m={row.message} agent={agent} acknowledged={acknowledged.has(row.message.key)} />)
      }
    }
  }
  return rows
})

const Row = memo(function Row({ m, agent, acknowledged }: { m: Message; agent: string; acknowledged: boolean }) {
  return (
    <div className={m.role} data-message={m.key}>
      <small>
        {m.role === 'user' ? 'You' : <><AgentIcon agent={agent} />{agentName(agent)}</>}
        {acknowledged && <ReceiptMark status="In conversation" />}
      </small>
      {m.role === 'assistant' ? <Answer text={m.text} /> : <div>{m.text}</div>}
    </div>
  )
}, (previous, next) => previous.acknowledged === next.acknowledged &&
  previous.agent === next.agent && sameMessage(previous.m, next.m))
