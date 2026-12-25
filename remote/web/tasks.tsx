import { useLayoutEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Activity, RefreshCw, X } from 'lucide-react'
import type { RemoteTasks, Response } from '../../src/remote/protocol'
import { noAnswer, type Client } from './client'
import { useDialog } from './dialog'
import './tasks.css'

export type TaskAccess = { client: Client; available: boolean; quiet: boolean }
type Reading = { tasks: RemoteTasks; received: number }

const POLL_MS = 3000
const STALE_MS = 10000
const unavailable = 'Unavailable'

// Each connection can have one outstanding read. Reopening waits out a
// previous read, but its result belongs only to the dialog that started it.
const pending = new WeakMap<Client, Promise<Response>>()

function useTasks(client: Client, quiet: boolean) {
  const [reading, setReading] = useState<Reading>()
  const [error, fail] = useState('')
  const [loading, setLoading] = useState(true)
  const [revision, retry] = useState(0)
  const [now, tick] = useState(Date.now)
  useLayoutEffect(() => {
    let timer: number | undefined
    let generation = 0
    async function read() {
      const mine = ++generation
      const previous = pending.get(client)
      if (previous) await previous
      if (mine !== generation || document.hidden) return
      setLoading(true)
      const request = client.request({ op: 'tasks.get' })
      pending.set(client, request)
      const reply = await request
      pending.delete(client)
      if (mine !== generation || document.hidden) return
      setLoading(false)
      if (reply.error || !reply.tasks) {
        fail(reply.error === noAnswer ? 'Task update timed out.' : reply.error || 'This PC cannot show tasks.')
      } else {
        const tasks = reply.tasks
        const received = Date.now()
        // The clocks of the phone and PC need not agree. Repeated samples
        // keep the first receipt time, even if a cached read succeeds.
        setReading(last => last?.tasks.sampledAtMs === tasks.sampledAtMs ? last : { tasks, received })
        tick(received)
        fail('')
      }
      timer = window.setTimeout(read, POLL_MS)
    }
    let clock: number | undefined
    function stop() {
      generation++
      clearTimeout(timer)
      clearInterval(clock)
    }
    function refresh() {
      stop()
      if (document.hidden) return
      tick(Date.now())
      clock = window.setInterval(() => tick(Date.now()), 1000)
      if (!quiet) void read()
    }
    refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [client, quiet, revision])
  const age = reading ? Math.max(0, now - reading.received) : 0
  return { tasks: reading?.tasks, error, loading, age, retry: () => retry(n => n + 1) }
}

function bytes(value: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return value.toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' ' + units[unit]
}

function duration(ms: number) {
  const seconds = Math.floor(ms / 1000)
  const minutes = Math.floor(seconds / 60)
  return minutes >= 60 ? Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm'
    : minutes ? minutes + 'm ' + seconds % 60 + 's' : seconds + 's'
}

function Metric({ label, text, percent }: { label: string; text?: string; percent?: number }) {
  return <div className="task-metric">
    <span>{label}</span>
    <strong>{text ?? unavailable}</strong>
    {percent !== undefined && <div aria-hidden="true"><div style={{ width: percent + '%' }} /></div>}
  </div>
}

function Summary({ tasks }: { tasks: RemoteTasks }) {
  const { cpuPercent, physicalTotalBytes: total, physicalAvailableBytes: free, allocated, capacity } = tasks
  const used = total && free !== undefined && free <= total ? total - free : undefined
  return <>
    <h3>Whole PC</h3>
    <div className="task-system">
      <Metric label="CPU usage" percent={cpuPercent}
        text={cpuPercent === undefined ? undefined : cpuPercent.toLocaleString(undefined, { maximumFractionDigits: 1 }) + '%'} />
      <Metric label="Physical RAM used" percent={used !== undefined && total ? used / total * 100 : undefined}
        text={used !== undefined && total ? bytes(used) + ' of ' + bytes(total) : undefined} />
    </div>
    <h3>Task runner · all panes</h3>
    <Metric label="Logical CPUs allocated" percent={capacity ? allocated / capacity * 100 : undefined}
      text={allocated + (capacity ? ' of ' + capacity : ' · capacity unavailable')} />
    <div className="task-counts">
      <strong>{tasks.running} running</strong>
      <span>{tasks.waiting} waiting</span>
    </div>
    {!tasks.running && !tasks.waiting && <p>{tasks.uninitialized
      ? 'The task runner has not been used yet.' : 'No running or waiting tasks.'}</p>}
  </>
}

function TaskRow({ row, age }: { row: RemoteTasks['rows'][number]; age: number }) {
  const { ticket, state, urgent, elapsedMs, cpus, privateBytes, privateAgeMs } = row
  const memoryAge = privateAgeMs === undefined ? undefined : privateAgeMs + age
  return <li>
    <div>
      <strong>{row.kind === 'build' ? 'Build' : 'Test'} #{ticket}</strong>
      {urgent && <strong className="task-urgent">Urgent</strong>}
      <span data-state={state}>{state === 'running' ? 'Running' : 'Waiting ' + duration(elapsedMs)}</span>
    </div>
    {state === 'running' && <>
      <div>{duration(elapsedMs)} · {cpus} logical {cpus === 1 ? 'CPU' : 'CPUs'}</div>
      <div>Private memory · {privateBytes !== undefined && memoryAge !== undefined && memoryAge < STALE_MS
        ? bytes(privateBytes) + ' (' + duration(memoryAge) + ' ago)' : unavailable}</div>
    </>}
  </li>
}

function TaskDialog({ client, quiet, trigger, close }: Omit<TaskAccess, 'available'> & {
  trigger: HTMLButtonElement
  close: () => void
}) {
  const dialog = useDialog(trigger, 'h2')
  const { tasks, error, age, loading, retry } = useTasks(client, quiet)
  const issue = quiet ? 'PC not responding. Updates paused.' : error || (age >= STALE_MS ? 'Update delayed.' : '')
  return <dialog ref={dialog} className="remote-dialog tasks-dialog" aria-labelledby="tasks-title"
    onCancel={event => { event.preventDefault(); event.stopPropagation(); close() }}>
    <div className="tasks-header">
      <Activity size={21} aria-hidden="true" />
      <h2 id="tasks-title" tabIndex={-1}>Tasks</h2>
      <button aria-label="Close tasks" onClick={close}><X size={20} aria-hidden="true" /></button>
    </div>
    <div className="tasks-body" role="region" aria-label="PC and task usage" tabIndex={0}>
      {issue ? <div className="tasks-issue">
        <p role="alert">{issue}{tasks && ' Showing the last reading.'}</p>
        {!quiet && <button disabled={loading} onClick={retry}><RefreshCw size={16} aria-hidden="true" />Retry</button>}
      </div> : !tasks && <div role="status">Reading tasks…</div>}
      {tasks && <>
        <Summary tasks={tasks} />
        {!!tasks.rows.length && <ul aria-label="Tasks across all panes">
          {tasks.rows.map(row => <TaskRow key={row.ticket} row={row} age={age} />)}
        </ul>}
      </>}
    </div>
    {tasks && <small className="tasks-timestamp">
      {tasks.truncated && <strong>Showing {tasks.rows.length} of {tasks.running + tasks.waiting} tasks.</strong>}
      {issue ? 'Last reading' : 'Updated'}{' '}
      <time dateTime={new Date(tasks.sampledAtMs).toISOString()}>{new Date(tasks.sampledAtMs).toLocaleTimeString()}</time>
      {' · '}{issue ? 'Out of date' : 'Updates every 3 s'}
    </small>}
  </dialog>
}

export function Tasks({ client, available, quiet }: TaskAccess) {
  const [trigger, show] = useState<HTMLButtonElement>()
  useLayoutEffect(() => { show(undefined) }, [client, available])
  if (!available) return <TaskUpgrade />
  return <>
    <button className="tasks-open" aria-haspopup="dialog" disabled={quiet} onClick={event => show(event.currentTarget)}>
      <Activity aria-hidden="true" size={17} />Tasks
    </button>
    {trigger && createPortal(<TaskDialog client={client} quiet={quiet} trigger={trigger}
      close={() => show(undefined)} />, document.body)}
  </>
}

function TaskUpgrade() {
  const [trigger, show] = useState<HTMLButtonElement>()
  return <>
    <button className="tasks-upgrade" aria-haspopup="dialog" onClick={event => show(event.currentTarget)}>
      Update PC for Tasks
    </button>
    {trigger && createPortal(<UpgradeDialog trigger={trigger} close={() => show(undefined)} />, document.body)}
  </>
}

function UpgradeDialog({ trigger, close }: { trigger: HTMLButtonElement; close: () => void }) {
  const dialog = useDialog(trigger, 'h2')
  return <dialog ref={dialog} className="remote-dialog tasks-dialog" aria-labelledby="upgrade-title" onCancel={close}>
    <div className="tasks-header">
      <h2 id="upgrade-title" tabIndex={-1}>Update PC for Tasks</h2>
      <button aria-label="Close instructions" onClick={close}><X size={20} aria-hidden="true" /></button>
    </div>
    <div className="tasks-body">
      <p>Update SwarmTerm on the connected PC, then reconnect this phone.</p>
      <p>Open Tasks from Workspaces to see CPU and memory usage and the queue for all panes.</p>
    </div>
  </dialog>
}
