import { useEffect, useRef, useState, useSyncExternalStore, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { useModalFocus } from '@/components/ui/use-modal-focus'
import { reconcileRequests, type Offer } from '@/lib/task-requests'
import { decideTask, taskRequests, onTaskInbox } from '@/tauri/tasks'
import { actionStyle } from './TaskOptions'

// Settings and the title bar share one poll. Never put request data in
// persisted stores, events or toasts. Only the count is shown outside Tasks.
interface Inbox { offers: Offer[]; unavailable: boolean }
let current: Inbox = { offers: [], unavailable: false }
const listeners = new Set<() => void>()
const submitted = new Set<string>()
let timer: ReturnType<typeof setTimeout> | undefined
let expiry: ReturnType<typeof setTimeout> | undefined
let pending = false
let dirty = false
let stop: Promise<() => void> | undefined

function publish(inbox: Inbox): void {
  if (!inbox.unavailable && !current.unavailable && !inbox.offers.length && !current.offers.length) return
  current = inbox
  clearTimeout(expiry)
  if (inbox.offers.length) {
    // Drop sensitive text even if a subsequent IPC read stalls.
    const first = Math.min(...inbox.offers.map(item => item.deadline))
    expiry = setTimeout(() => {
      const now = Date.now()
      publish({ ...current, offers: current.offers.filter(item => item.deadline > now) })
    }, Math.max(0, first - Date.now()))
  }
  listeners.forEach(listener => listener())
}

async function refresh(): Promise<void> {
  clearTimeout(timer)
  if (pending) { dirty = true; return }
  if (document.hidden || !listeners.size) return
  pending = true
  const started = Date.now()
  try {
    const requests = await taskRequests()
    if (document.hidden || !listeners.size) return
    const offers = reconcileRequests(current.offers, requests, started)
      .filter(item => item.deadline > Date.now() && !submitted.has(item.request.taskId))
    publish({ offers, unavailable: false })
  } catch {
    publish({ offers: [], unavailable: true })
  } finally {
    pending = false
    if (dirty) { dirty = false; void refresh() }
    else if (!document.hidden && listeners.size && (current.offers.length || current.unavailable)) timer = setTimeout(refresh, 2000)
  }
}

function visibility(): void {
  if (document.hidden || !listeners.size) {
    clearTimeout(timer)
    publish({ offers: [], unavailable: false })
  } else void refresh()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (listeners.size === 1) {
    stop = onTaskInbox(() => void refresh()).then(unlisten => {
      void refresh()
      return unlisten
    }).catch(() => () => {})
    document.addEventListener('visibilitychange', visibility)
    visibility()
  }
  return () => {
    listeners.delete(listener)
    if (!listeners.size) {
      void stop?.then(unlisten => unlisten())
      stop = undefined
      document.removeEventListener('visibilitychange', visibility)
      visibility()
    }
  }
}

export function useTaskInbox(): Inbox {
  return useSyncExternalStore(subscribe, () => current)
}

interface ReviewProps {
  reviewKey: symbol
  done: (notice: string) => void
}

function TaskReview({ reviewKey, done }: ReviewProps): ReactElement {
  const { offers } = useTaskInbox()
  const offer = offers.find(item => item.key === reviewKey)
  const deny = useRef<HTMLButtonElement>(null)
  const [lead, sign] = useState(false)
  const [now, tick] = useState(Date.now)
  const busy = useRef(false)
  const [sending, setSending] = useState(false)
  const root = useModalFocus(true, () => void submit(false), undefined)
  useEffect(() => {
    deny.current?.focus()
    const interval = setInterval(() => tick(Date.now()), 1000)
    return () => clearInterval(interval)
  }, [])

  async function submit(approve: boolean): Promise<void> {
    if (busy.current) return
    const latest = current.offers.find(item => item.key === reviewKey)
    if (!latest || latest.deadline <= Date.now()) {
      done('This request is no longer available.')
      return
    }
    const { taskId, urgent } = latest.request
    if (approve && (document.hidden || !document.hasFocus() || (urgent && !lead))) return
    if (submitted.has(taskId)) return
    busy.current = true
    submitted.add(taskId)
    setSending(true)
    publish({ ...current, offers: current.offers.filter(item => item.key !== reviewKey) })
    try {
      await decideTask(taskId, approve, approve && urgent && lead)
      done(approve ? 'Approved once. Check the queue for progress.' : 'Request denied.')
    } catch {
      done('Decision unconfirmed. Check Tasks before starting another job.')
    }
  }

  const seconds = offer ? Math.ceil((offer.deadline - now) / 1000) : 0
  const job = offer && seconds > 0 ? offer.request : undefined
  return createPortal(
    <div className="fixed inset-0 z-[210] flex items-center justify-center bg-black/60"
      onMouseDown={event => { event.stopPropagation(); if (event.target === event.currentTarget) void submit(false) }}>
      <div ref={root} role="dialog" aria-modal="true" aria-label="Review task request"
        className="theme-elevated flex max-h-[92vh] w-[640px] max-w-[95vw] flex-col overflow-hidden rounded-lg border border-border bg-card text-sm text-foreground shadow-lg">
        <header className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <h2 className="font-semibold">Review task request</h2>
          {job && <span className="text-xs tabular-nums text-muted-foreground">Expires in {seconds}s</span>}
        </header>
        {job ? <>
          <div className="min-h-0 space-y-3 overflow-auto break-words p-4">
            {job.title && <p className="break-all">Proposed title � <bdi>{job.title}</bdi></p>}
            <p className="break-all"><strong>{job.agent}</strong> · Pane {job.pane} · {job.kind}</p>
            <div>
              <p className="mb-1 text-xs text-muted-foreground">Command</p>
              <pre className="select-text whitespace-break-spaces break-all rounded border border-border bg-background p-3 font-mono text-sm">{job.command}</pre>
            </div>
            <div>
              <p className="mb-1 text-xs text-muted-foreground">Starting folder</p>
              <code className="block select-text whitespace-break-spaces break-all">{job.cwd}</code>
            </div>
            <p>Wait up to {job.waitMinutes} min · Run up to {job.maxRunMinutes} min</p>
            <p>{job.priority === 'Idle' ? 'Idle' : 'Below normal'} priority · {job.urgent ? 'Urgent queue' : 'Normal queue'} · {job.noRebalance ? 'Fixed P-cores' : 'Automatic rebalancing'} · No RAM limit</p>
            <div className="space-y-2 rounded border border-border bg-muted/50 p-3 text-xs leading-relaxed">
              <p><strong>Runs as your desktop user in cmd.exe, outside the CLI sandbox.</strong> It can access files outside this folder. Workspace rules still apply.</p>
              <p>No interactive input or output. The agent gets the result and exit code. Task history records the folder. Command previews and existing wrappers can save secrets.</p>
            </div>
            {job.urgent && <label className="flex items-start gap-2 font-medium">
              <input type="checkbox" className="mt-1" checked={lead} onChange={event => sign(event.target.checked)} />
              I have lead authorization to move this job ahead of normal requests.
            </label>}
          </div>
          <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-3">
            <span className="mr-auto text-xs text-muted-foreground">Closing this review denies the request.</span>
            <button type="button" className={actionStyle} ref={deny} onClick={() => void submit(false)}>Deny</button>
            <button type="button" className={actionStyle + ' bg-primary text-primary-foreground enabled:hover:bg-primary/90'}
              disabled={job.urgent && !lead}
              onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation() } }}
              onClick={event => { if (event.isTrusted) void submit(true) }}>Approve once</button>
          </footer>
        </> : <div className="space-y-3 p-4">
          <p role="status">{sending ? 'Submitting decision…' : 'This request expired, changed or is no longer available.'}</p>
          {!sending && <button type="button" autoFocus className={actionStyle} onClick={() => done('')}>Back to requests</button>}
        </div>}
      </div>
    </div>, document.body)
}

export function TaskApprovals(): ReactElement {
  const { offers, unavailable } = useTaskInbox()
  const [review, select] = useState<symbol>()
  const [notice, notify] = useState('')
  return (
    <div className="min-h-0 overflow-auto">
      {notice && <p className="break-words px-4 py-3" role="status">{notice}</p>}
      {unavailable ? <p className="px-4 py-3" role="alert">Task requests unavailable. Checking again…</p>
        : !offers.length ? <p className="p-6 text-center text-muted-foreground">No pending requests</p>
        : <ol className="divide-y divide-border">{offers.map(({ request, key }) =>
          <li key={request.taskId} className="flex items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0 break-all">
              <p className="font-medium">{request.agent} · {request.kind}{request.urgent && ' · Urgent'}</p>
              <p className="text-xs text-muted-foreground">Pane {request.pane}</p>
            </div>
            <button type="button" className={actionStyle}
              onClick={() => { notify(''); select(key) }}>Review</button>
          </li>)}</ol>}
      {review && <TaskReview reviewKey={review} done={message => { select(undefined); notify(message) }} />}
    </div>
  )
}
