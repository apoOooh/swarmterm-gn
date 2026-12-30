import { MessageTime } from './message-time'
import { ReplyButton } from './reply'
import { memo, type ReactNode } from 'react'
import type { Message } from '../../src/remote/protocol'
import { sameMessage, type timeline } from './activity'
import { SubagentEvent, ToolGroup, type ToggleTools } from './activity-rows'
import { AgentIcon, agentName } from './agent'
import { MediaPreview } from './media'
import { Answer } from './answer'
import './conversation.css'
import { Outgoing, ReceiptMark, SentFiles, type Receipts } from './receipts'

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
  // Unconfirmed sends belong where they were composed. Keeping them at
  // the bottom can bury an answer above its own prompt during a live watch.
  const positions = new Map<string, number>()
  const dated: { at: number; before: number }[] = []
  let count = 0
  for (const section of sections) for (const row of section.rows) {
    if (row.kind === 'message' && row.message.at) {
      const at = Date.parse(row.message.at)
      if (Number.isFinite(at)) dated.push({ at, before: count })
    }
    count++
    if (row.kind === 'tools') for (const item of row.items) positions.set(item.key, count)
    else positions.set(row.kind === 'message' ? row.message.key : row.key, count)
  }
  const acknowledged = new Map<string, Receipts[number]>()
  const pendingAt = new Map<number, Receipts>()
  // A send from Live output may have no chat anchor. Bound it by the
  // next known send, so it cannot push that send below its reply.
  let ceiling = count
  const placement = new Map<number, number>()
  for (const receipt of [...receipts ?? []].reverse()) {
    if (receipt.matched) {
      acknowledged.set(receipt.matched, receipt)
      const row = positions.get(receipt.matched)
      if (row !== undefined) ceiling = row - 1
    } else {
      const anchor = receipt.after === '' ? 0 : positions.get(receipt.after ?? '')
      // Image-only sends from Live output may have neither an anchor nor
      // matching transcript text. Don't pin them below all later replies.
      const byTime = anchor === undefined && receipt.started !== undefined
        ? dated.find(row => row.at > receipt.started!)?.before : undefined
      ceiling = Math.min(ceiling, anchor ?? byTime ?? ceiling)
      placement.set(receipt.key, ceiling)
    }
  }
  let floor = 0
  for (const receipt of receipts ?? []) {
    if (receipt.matched) floor = positions.get(receipt.matched) ?? floor
    else {
      floor = Math.max(floor, placement.get(receipt.key)!)
      pendingAt.set(floor, [...(pendingAt.get(floor) ?? []), receipt])
    }
  }
  let position = 0
  function outgoing() {
    const group = pendingAt.get(position++)
    if (group) rows.push(<Outgoing key={'pending-' + group[0].key} receipts={group} />)
  }
  outgoing()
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
        rows.push(<Row key={row.message.key} m={row.message} agent={agent} acknowledged={acknowledged.get(row.message.key)} />)
      }
      outgoing()
    }
  }
  return rows
})

function UserMessage({ m }: { m: Message }) {
  // Paths are only display text. A PC-issued handle with exact offsets is
  // required for a read. Legacy uploads have no retained copy.
  const paths = /"[^"\r\n]*[\\/]swarmterm-phone-[\w-]+[\\/]attachment\.(?:png|jpe?g|webp)"/gi
  const parts: ReactNode[] = []
  let offset = 0
  for (const match of m.text.matchAll(paths)) {
    const end = match.index + match[0].length
    const ref = m.media?.find(r => r.start === match.index && r.end === end && r.item?.inline && r.item.id === r.id)
    parts.push(m.text.slice(offset, match.index))
    parts.push(ref ? <MediaPreview key={match.index} id={ref.id} /> :
      <details key={match.index} className="missing-upload">
        <summary>Image unavailable. Older PC copies expired after an hour or on exit. Show path</summary>
        <bdi>{match[0]}</bdi>
      </details>)
    offset = end
  }
  return <div>{parts}{m.text.slice(offset)}</div>
}

const Row = memo(function Row({ m, agent, acknowledged }: { m: Message; agent: string; acknowledged?: Receipts[number] }) {
  return (
    <div className={m.role} data-message={m.key}>
      <small>
        {m.role === 'user' ? 'You' : <><AgentIcon agent={agent} />{agentName(agent)}</>}
        <MessageTime at={m.at ?? acknowledged?.started} />
        {m.role === 'assistant' && <ReplyButton m={m} agent={agent} />}
        {acknowledged && <ReceiptMark status="In conversation" />}
      </small>
      {m.role === 'assistant' ? <Answer text={m.text} media={m.media} />
        : acknowledged?.previews?.length ? <SentFiles row={acknowledged} /> : <UserMessage m={m} />}
    </div>
  )
}, (previous, next) => previous.acknowledged === next.acknowledged &&
  previous.agent === next.agent && sameMessage(previous.m, next.m))
