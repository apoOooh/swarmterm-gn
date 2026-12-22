import { memo, type ReactNode } from 'react'
import type { Message } from '../../src/remote/protocol'
import { sameMessage, type timeline } from './activity'
import { SubagentEvent, ToolGroup, type ToggleTools } from './activity-rows'
import { AgentIcon, agentName } from './agent'
import { Answer } from './answer'
import './conversation.css'

// Keep a single list of keyed siblings: when a gap closes neither side
// should remount, lose an expanded tool, or invalidate the scroll anchor.
export const Messages = memo(function Messages({ sections, agent, pending, earlier, toggle }: {
  sections: ReturnType<typeof timeline>
  agent: string
  pending: boolean
  earlier: (before: string) => void
  toggle: ToggleTools
}) {
  const rows: ReactNode[] = []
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
        rows.push(<Row key={row.message.key} m={row.message} agent={agent} />)
      }
    }
  }
  return rows
})

const Row = memo(function Row({ m, agent }: { m: Message; agent: string }) {
  return (
    <div className={m.role} data-message={m.key}>
      <small>
        {m.role === 'user' ? 'You' : <><AgentIcon agent={agent} />{agentName(agent)}</>}
      </small>
      {m.role === 'assistant' ? <Answer text={m.text} /> : <div>{m.text}</div>}
    </div>
  )
}, (previous, next) => previous.agent === next.agent && sameMessage(previous.m, next.m))
