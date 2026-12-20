import { memo, type ReactNode } from 'react'
import type { Message, Page } from '../../src/remote/protocol'
import { AgentIcon, agentName } from './agent'
import { Answer } from './answer'
import './conversation.css'

// Keep a single list of keyed siblings: when a gap closes neither side
// should remount, lose an expanded tool, or invalidate the scroll anchor.
export const Messages = memo(function Messages({ sections, agent, pending, earlier }: {
  sections: Page[]
  agent: string
  pending: boolean
  earlier: (before: string) => void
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
    for (const m of section.messages) rows.push(<Row key={m.key} m={m} agent={agent} />)
  }
  return rows
})

const Row = memo(function Row({ m, agent }: { m: Message; agent: string }) {
  return (
    m.role === 'tool' ? (
      <details data-message={m.key}>
        <summary>Tool activity</summary>
        <pre>{m.text}</pre>
      </details>
    ) : (
      <div className={m.role} data-message={m.key}>
        <small>
          {m.role === 'user' ? 'You' : <><AgentIcon agent={agent} />{agentName(agent)}</>}
        </small>
        {m.role === 'assistant' ? <Answer text={m.text} /> : <div>{m.text}</div>}
      </div>
    )
  )
})
