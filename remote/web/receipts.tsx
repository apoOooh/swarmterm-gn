import { MessageTime } from './message-time'
import { FileTile } from './file-preview'
import { useMemo, useReducer, useRef, useState } from 'react'
import { Check, CheckCheck, Clock3, ListOrdered, CircleHelp } from 'lucide-react'
import { sanitizePromptText } from '../../src/lib/prompt-sanitize'
import { valid } from '../../src/remote/channel'
import type { Message } from '../../src/remote/protocol'

type Status = 'Uploading' | 'Sending' | 'Sent to pane' | 'Queued in CLI' | 'Delivery unknown' | 'In conversation'
type Receipt = {
  id: symbol
  origin: string
  key: number
  text: string
  files: string[]
  previews?: File[]
  status: Status
  queuedId?: string
  matched?: string
  started?: number
  after?: string
  imageHandle?: string
}
type Action =
  | { type: 'start'; item: Receipt }
  | { type: 'submitted'; id: symbol; origin: string; started: number; after?: string; imageHandle?: string }
  | { type: 'reply'; id: symbol; status?: Status; queuedId?: string }
  | { type: 'queues'; live: Map<string, string>; only?: symbol }
  | { type: 'stop'; unsent?: symbol }
  | { type: 'page'; origin: string; messages: Message[] }

const normalize = (s: string) => s.replace(/\r\n?/g, '\n').trim()

function matches(row: Receipt, text: string) {
  const paths = row.files.length ? text.match(/"[^"\r\n]*[\\/]swarmterm-phone-[\w-]+[\\/]attachment\.\w+"/g) : undefined
  if (row.files.length && paths?.length !== row.files.length) return false
  if (paths?.some((path, i) => !path.toLowerCase().endsWith('.' + row.files[i].split('.').pop()!.toLowerCase() + '"'))) return false
  const body = paths ? text.slice(0, -paths.join(' ').length) : text
  return (!paths || text.endsWith(paths.join(' '))) && normalize(body) === normalize(sanitizePromptText(row.text))
}

// Only a watch of the newest page provides evidence of delivery. Pagination
// and earlier repeats of the same words must never consume another send.
export function reduceReceipts(rows: Receipt[], action: Action): Receipt[] {
  switch (action.type) {
    case 'start': {
      // Retain original files only in memory. Keep the newest complete sets
      // within 32 MiB (four maximum-size attachments), preserving older receipts.
      let remaining = 32 * 1024 * 1024
      const next = [...rows.slice(-99), action.item]
      for (let i = next.length - 1; i >= 0; i--) {
        const row = next[i]
        if (!row.previews) continue
        remaining -= row.previews.reduce((sum, file) => sum + file.size, 0)
        if (remaining < 0) next[i] = { ...row, previews: undefined }
      }
      return next
    }
    case 'submitted': return rows.map(r => r.id !== action.id || r.origin !== action.origin ? r
      : { ...r, status: 'Sending', started: action.started, after: action.after, imageHandle: action.imageHandle })
    case 'stop': return rows.filter(r => r.id !== action.unsent && r.status !== 'Uploading')
      .map(r => r.status === 'Sending' ? { ...r, status: 'Delivery unknown' } : r)
    case 'queues': {
      let next = rows
      for (const [i, row] of rows.entries()) {
        if (row.status !== 'Queued in CLI' || (action.only && action.only !== row.id)) continue
        const current = action.live.get(row.origin)
        if (current && row.queuedId === current) continue
        if (next === rows) next = rows.slice()
        // The CLI acknowledged receipt, but only a transcript match proves saving.
        // Older desktops omit the queue ID. Bind once, never to a replacement.
        next[i] = current && !row.queuedId ? { ...row, queuedId: current }
          : { ...row, status: 'Sent to pane', queuedId: undefined }
      }
      return next
    }
    case 'reply': return rows.flatMap(r => {
      if (r.id !== action.id || (r.matched && action.status)) return [r]
      return action.status ? [{ ...r, status: action.status, queuedId: action.queuedId }] : []
    })
    case 'page': {
      if (!rows.some(r => r.origin === action.origin && !r.matched)) return rows
      const positions = new Map(action.messages.map((m, i) => [m.key, i]))
      let next = rows
      for (const [index, message] of action.messages.entries()) {
        if (message.role !== 'user' || next.some(r => r.origin === action.origin && r.matched === message.key)) continue
        const at = Date.parse(message.at ?? '')
        // Where identical sends straddle different transcript boundaries,
        // prefer the closest preceding one. Keep FIFO for equal boundaries.
        const text = normalize(message.text)
        const image = message.codexImage || message.imageReceipt !== undefined
        if (image && (!message.codexImage || message.text !== '[Image #1]' || !valid(message.imageReceipt) ||
            action.messages.filter(m => m.imageReceipt === message.imageReceipt).length !== 1)) continue
        let hit: Receipt | undefined
        let closest = -2
        let ambiguous = false
        for (const r of next) {
          if (r.origin !== action.origin || r.matched || r.started === undefined) continue
          const anchor = r.after === '' ? -1 : positions.get(r.after ?? '')
          if (anchor === undefined ? !Number.isFinite(at) || at < r.started - 2000 : index <= anchor) continue
          const boundary = anchor ?? -1
          if (boundary < closest) continue
          if (image) {
            // Typed placeholders and ordinary PC pastes carry no matching
            // consumed upload handle. Never infer identity by time alone.
            if (anchor === undefined || !Number.isFinite(at) || at < r.started - 2000 ||
                r.imageHandle !== message.imageReceipt || r.text.trim() || r.files.length !== 1 ||
                !/\.(?:png|jpe?g|webp)$/i.test(r.files[0])) continue
          } else if (!matches(r, text)) continue
          if (boundary === closest) {
            // Different uploads can have the same text and extensions.
            // FIFO would display the wrong photo if only the second was saved.
            if (r.files.length || hit?.files.length) ambiguous = true
            continue
          }
          ambiguous = false
          closest = boundary
          hit = r
        }
        if (hit && !ambiguous) next = next.map(r => r === hit ? { ...r, matched: message.key, status: 'In conversation' } : r)
      }
      return next
    }
  }
}

export function useReceipts(origin?: string) {
  const [rows, record] = useReducer(reduceReceipts, [])
  const tails = useRef(new Map<string, string>())
  const receipts = useMemo(() => rows.filter(r => r.origin === origin), [origin, rows])
  return {
    receipts,
    // Preserve the boundary at send time. An intervening watch can contain
    // a later turn before this prompt has appeared in the transcript.
    record(action: Exclude<Action, { type: 'page' }>) {
      record(action.type === 'submitted' ? { ...action, after: tails.current.get(action.origin) } : action)
    },
    observe(origin: string, messages: Message[]) {
      const known = tails.current
      record({ type: 'page', origin, messages })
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
  'In conversation': CheckCheck, 'Sent to pane': Check, 'Sending': Clock3, 'Uploading': Clock3,
  'Delivery unknown': CircleHelp, 'Queued in CLI': ListOrdered,
}
export function ReceiptMark({ status }: { status: Status }) {
  const Icon = icons[status]
  const [detail, show] = useState(false)
  const hint = status === 'Sent to pane' ? 'The CLI received your message.'
    : status === 'In conversation' ? 'The message appears in the saved conversation.' : undefined
  if (hint) return <button className="receipt receipt-help" aria-expanded={detail} title={hint}
    aria-label={status} onClick={() => show(!detail)}>
    <Icon size={16} aria-hidden="true" />{detail && <span>{hint}</span>}
  </button>
  return <span className="receipt" role="img" aria-label={status} title={status}>
    <Icon size={16} aria-hidden="true" />
    {status === 'Uploading' || status === 'Queued in CLI' || status === 'Delivery unknown' ? status : null}
  </span>
}

export function SentFiles({ row }: { row: Receipts[number] }) {
  return <>
    <div>{row.text}</div>
    {row.previews?.length ? row.previews.map((file, i) => <FileTile file={file} key={i} />)
      : row.files.length > 0 && <div>{row.files.join(', ')}</div>}
  </>
}

export function Outgoing({ receipts }: { receipts: Receipts }) {
  return receipts.map(r => !r.matched && (
    <div key={r.key} className="user" data-message={'outgoing-' + r.key}>
      <small>You <MessageTime at={r.started} /><ReceiptMark status={r.status} /></small>
      <SentFiles row={r} />
    </div>
  ))
}
