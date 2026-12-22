import { useMemo, useReducer, useRef } from 'react'
import { Check, CheckCheck, Clock3, ListOrdered, CircleHelp } from 'lucide-react'
import { sanitizePromptText } from '../../src/lib/prompt-sanitize'
import type { Message } from '../../src/remote/protocol'

type Status = 'Sending' | 'Sent to pane' | 'Queued in CLI' | 'Delivery unknown' | 'In conversation'
type Receipt = {
  id: symbol
  origin: string
  key: number
  text: string
  files: string[]
  status: Status
  matched?: string
  started: number
}
type Action =
  | { type: 'start'; item: Receipt }
  | { type: 'reply'; id: symbol; status?: Status }
  | { type: 'stop' }
  | { type: 'page'; origin: string; messages: Message[]; tail?: string }

const normalize = (s: string) => s.replace(/\r\n?/g, '\n').trim()

function matches(row: Receipt, text: string) {
  const paths = row.files.length ? text.match(/"[^"\r\n]*[\\/]swarmterm-phone-[\w-]+[\\/]attachment\.\w+"/g) : undefined
  if (row.files.length && paths?.length !== row.files.length) return false
  const body = paths ? text.slice(0, -paths.join(' ').length) : text
  return (!paths || text.endsWith(paths.join(' '))) && normalize(body) === normalize(sanitizePromptText(row.text))
}

// Only a watch of the newest page provides evidence of delivery. Pagination
// and earlier repeats of the same words must never consume another send.
function reduce(rows: Receipt[], action: Action): Receipt[] {
  switch (action.type) {
    case 'start': return [...rows.slice(-99), action.item]
    case 'stop': return rows.map(r => r.status === 'Sending' ? { ...r, status: 'Delivery unknown' } : r)
    case 'reply': return rows.flatMap(r => {
      if (r.id !== action.id || (r.matched && action.status)) return [r]
      return action.status ? [{ ...r, status: action.status }] : []
    })
    case 'page': {
      if (!rows.some(r => r.origin === action.origin && !r.matched)) return rows
      const start = action.messages.findIndex(m => m.key === action.tail)
      let next = rows
      for (const message of action.messages.slice(start + 1)) {
        if (message.role !== 'user' || next.some(r => r.origin === action.origin && r.matched === message.key)) continue
        const at = Date.parse(message.at ?? '')
        const hit = next.find(r => r.origin === action.origin && !r.matched &&
          (start >= 0 || action.tail === '' || (Number.isFinite(at) && at >= r.started - 2000)) &&
          matches(r, normalize(message.text)))
        if (hit) next = next.map(r => r === hit ? { ...r, matched: message.key, status: 'In conversation' } : r)
      }
      return next
    }
  }
}

export function useReceipts(origin?: string) {
  const [rows, record] = useReducer(reduce, [])
  const tails = useRef(new Map<string, string>())
  const receipts = useMemo(() => rows.filter(r => r.origin === origin), [origin, rows])
  return {
    receipts, record,
    observe(origin: string, messages: Message[]) {
      const known = tails.current
      record({ type: 'page', origin, messages, tail: known.get(origin) })
      // An empty watch can be a transient scan of filtered records.
      // Retain the previous boundary so an old repeat cannot count again.
      const tail = messages.at(-1)?.key ?? known.get(origin) ?? ''
      known.delete(origin)
      known.set(origin, tail)
      if (known.size > 100) known.delete(known.keys().next().value!)
    },
  }
}

export type Receipts = ReturnType<typeof useReceipts>['receipts']
const icons = {
  'In conversation': CheckCheck, 'Sent to pane': Check, 'Sending': Clock3,
  'Delivery unknown': CircleHelp, 'Queued in CLI': ListOrdered,
}
export function ReceiptMark({ status }: { status: Status }) {
  const Icon = icons[status]
  return <span className="receipt" role="img" aria-label={status} title={status}>
    <Icon size={16} aria-hidden="true" />
    {status === 'Queued in CLI' || status === 'Delivery unknown' ? status : null}
  </span>
}

export function Outgoing({ receipts }: { receipts: Receipts }) {
  return receipts.map(r => !r.matched && (
    <div key={r.key} className="user" data-message={'outgoing-' + r.key}>
      <small>You <ReceiptMark status={r.status} /></small>
      <div>{r.text}</div>
      {r.files.length > 0 && <div>{r.files.join(', ')}</div>}
    </div>
  ))
}
