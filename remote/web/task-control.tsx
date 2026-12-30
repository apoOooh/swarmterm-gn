import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { Activity, ArrowLeft, Ellipsis, GripVertical, Hammer, PanelsTopLeft, X } from 'lucide-react'
import type { TaskChange, TaskItem, TaskList, TaskScope } from '../../src/remote/task-control-protocol'
import type { Client } from './client'
import { useDialog } from './dialog'
import { control, bytes, duration, title, usage } from './task-data'
import { TaskDetail } from './task-detail'
import { Actions, move, type ActionSheet } from './task-actions'
import './task-control.css'

type Entry = { client: Client; scope?: TaskScope; quiet: boolean }
type View = { archive?: boolean; scope?: TaskScope; cursor?: string; locate?: string; scroll?: number; selected?: string }

export function ControlEntry({ client, scope, quiet }: Entry) {
  const [trigger, open] = useState<HTMLButtonElement>()
  const [summary, show] = useState<TaskList>()
  const [error, fail] = useState(false)
  const [hidden, hide] = useState(document.hidden)
  useLayoutEffect(() => {
    const changed = () => hide(document.hidden)
    document.addEventListener('visibilitychange', changed)
    return () => document.removeEventListener('visibilitychange', changed)
  }, [])
  useLayoutEffect(() => {
    let stop = false
    show(undefined)
    fail(false)
    if (quiet || hidden || !scope || scope.branch || trigger) return
    let timer: number
    async function read() {
      const { list } = await control(client, { kind: 'summary', scope })
      if (stop) return
      show(list)
      fail(!list)
      timer = window.setTimeout(read, 1000)
    }
    void read()
    return () => { stop = true; clearTimeout(timer) }
  }, [quiet, client, hidden, trigger])
  useLayoutEffect(() => { open(undefined) }, [client])
  const preview = scope && !scope.branch
  const reason = summary?.incomplete
  const counts = !summary ? error || quiet ? 'Unavailable' : 'Reading…'
    : !summary.rows.length ? reason ? '' : 'No active tasks'
    : summary.running + ' running · ' + summary.waiting + ' queued'
  const remaining = summary ? Math.max(0, summary.running + summary.waiting - Math.min(3, summary.rows.length)) : 0
  const extra = [summary?.agentCount ? summary.agentCount + ' from agents' : '',
    remaining ? '+' + remaining + ' more' : ''].filter(Boolean).join(' · ')
  return <>
    <button className={preview ? 'tasks-open tc-entry' : 'tasks-open'} disabled={quiet} aria-haspopup="dialog"
      aria-label={preview ? ['Tasks', 'This session', counts, extra, reason].filter(Boolean).join(' · ') : 'Tasks'}
      onClick={e => open(e.currentTarget)}>
      <Activity size={18} />{preview ? <>
        <b>Tasks</b><span className="tc-counts">{counts}</span>
        {summary?.rows.slice(0,3).map(row => <span className="tc-preview" key={row.id}>
          <bdi>{title(row)}</bdi><small>{row.origin}</small></span>)}
        {extra && <span className="tc-note">{extra}</span>}
        {reason && <span className="tc-note">{reason}</span>}
      </> : <span className="tasks-label">Tasks</span>}
    </button>
    {trigger && createPortal(<Dashboard {...{ client, scope, quiet, trigger }} paused={quiet || hidden}
      close={() => open(undefined)} />, document.body)}
  </>
}

function Metrics({ list }: { list: TaskList }) {
  const total = list.physicalTotalBytes
  const free = list.physicalAvailableBytes
  const used = total && free != null && free <= total ? total - free : undefined
  const cores = list.physicalAllocated ?? list.allocated
  const capacity = list.physicalAllocated == null ? list.capacity : list.physicalCapacity
  return <><article className="tc-metrics">
    <div>PC CPU<b>{list.cpuPercent == null ? '—' : Math.round(list.cpuPercent) + '%'}</b>
      {list.cpuPercent != null && <progress max={100} value={list.cpuPercent} />}</div>
    <div>PC RAM<b>{used == null ? '—' : bytes(used)}</b>{!!total && used != null && <progress max={total} value={used} />}</div>
    <div>{list.physicalAllocated == null ? 'Logical CPUs' : 'Runner cores'}<b>{cores} / {capacity || '—'}</b>
      {!!capacity && <progress max={capacity} value={cores} />}</div>
  </article>
  {!!list.drives?.length && <div className="tc-drives">
    {list.drives.map(d=><span key={d.drive}>
      {d.system ? d.project ? 'System + project' : 'System' : 'Project'} {d.drive}
      <b>{d.freeBytes == null ? 'Unavailable' : bytes(d.freeBytes)+' free'}</b>
    </span>)}
  </div>}</>
}

function Dashboard({ client, scope: initial, paused, trigger, close }: Entry & {
  paused: boolean; trigger: HTMLButtonElement; close: () => void
}) {
  const dialog = useDialog(trigger, 'h2')
  const root = initial && { ...initial, branch: undefined }
  const [view, replace] = useState<View>({ scope: initial })
  const history = useRef<View[]>([])
  const scroll = useRef<HTMLDivElement>(null)
  const backButton = useRef<HTMLButtonElement>(null)
  const [selected, select] = useState<string>()
  const [list, setList] = useState<TaskList>()
  const [aliases, rename] = useState(new Map<string,string>())
  const [sheet, edit] = useState<ActionSheet>()
  const [issue, warn] = useState('')
  const [result, report] = useState('')
  const [undo, remember] = useState<{ id: string; change: TaskChange }>()
  const [savingDays, saving] = useState(false)
  const [refresh, retry] = useState(0)
  const { scope, archive } = view
  const stale = useRef(0)
  const drag = useRef<() => void>(() => {})
  const restore = useRef<HTMLButtonElement | null>(null)
  const restored = useRef(false)
  function navigate(next: View, back = false) {
    if (!back) history.current.push({ ...view, scroll: scroll.current?.scrollTop, selected })
    restored.current = false
    select(next.selected)
    remember(undefined)
    report('')
    setList(undefined)
    replace(next)
  }
  function back() {
    if (selected) {
      select(undefined)
      requestAnimationFrame(() => restore.current?.focus({ preventScroll: true }))
    } else if (history.current.length) navigate(history.current.pop()!, true)
    else close()
  }
  useLayoutEffect(() => {
    if (selected) backButton.current?.focus()
  }, [selected])
  useLayoutEffect(() => {
    if (list && !restored.current && scroll.current) {
      restored.current = true
      scroll.current.scrollTop = view.scroll ?? 0
      if (view.locate) {
        const card = [...scroll.current.querySelectorAll<HTMLElement>('[data-row]')].find(el => el.dataset.row === view.locate)
        if (card) card.scrollIntoView({ block: 'center' })
        else report('This task is no longer available.')
      }
    }
  }, [list, view])
  useLayoutEffect(() => {
    if (paused) {
      setList(undefined)
      rename(new Map())
      edit(undefined)
      report('')
      return
    }
    let stop = false
    let timer: number
    stale.current = Date.now()
    let sampled: number | undefined
    warn('')
    const clock = window.setInterval(() => {
      if (Date.now() - stale.current >= 10000) warn('Update delayed.')
    }, 1000)
    async function read() {
      const { list: next, message } = await control(client,
        archive ? { kind:'history', offset:Number(view.cursor ?? 0) } :
        { kind: 'list', scope: view.scope, cursor: view.cursor, locate: view.locate })
      if (stop) return
      if (!next && (view.cursor || view.locate) && message?.startsWith('Queue changed')) {
        report(message)
        replace({ scope: view.scope })
        return
      }
      setList(next)
      if (!next) {
        warn(message || 'Tasks unavailable')
        edit(undefined)
      } else if (next.sampledAtMs !== sampled) {
        stale.current = Date.now()
        sampled = next.sampledAtMs
        warn('')
      }
      timer = window.setTimeout(read, 1000)
    }
    void read()
    return () => { stop = true; clearTimeout(timer); clearInterval(clock); drag.current() }
  }, [client, paused, view, refresh])

  useLayoutEffect(() => () => drag.current(), [list?.revision])
  function actions(row: TaskItem, button: HTMLButtonElement, change?: TaskChange) {
    if (scope || !list || issue) return
    edit({ row, trigger: button, list, change })
  }
  function grip(event: PointerEvent<HTMLButtonElement>, row: TaskItem) {
    if (!list || !event.isPrimary || event.button !== 0) return
    drag.current()
    const node = event.currentTarget
    const box = scroll.current!
    node.setPointerCapture(event.pointerId)
    let line: HTMLElement | null = null
    let change: TaskChange | undefined
    let y = event.clientY
    let x = event.clientX
    function track() {
      line?.removeAttribute('data-drop')
      change = undefined
      const bounds = box.getBoundingClientRect()
      if (y < bounds.top || y > bounds.bottom || x < bounds.left || x > bounds.right) return
      if (y < bounds.top + 36) box.scrollTop -= 9
      if (y > bounds.bottom - 36) box.scrollTop += 9
      line = document.elementFromPoint(x,y)?.closest<HTMLElement>('[data-row],[data-group]') ?? null
      if (!line || !box.contains(line)) return
      const target = list!.rows.find(r => r.id === line!.dataset.row)
      const band = target?.state ?? line.dataset.group
      const boundsRow = line.getBoundingClientRect()
      const after = y > boundsRow.top + boundsRow.height / 2
      if (band !== row.state) change = { action: row.state === 'running' ? 'requeue' : 'start' }
      else if (target && target !== row && row.state === 'waiting' && row.urgent === target.urgent) change = move(row, target, after)
      if (change && row.actions?.includes(change.action)) line.dataset.drop = after ? 'after' : 'before'
      else change = undefined
    }
    const timer = window.setInterval(track, 40)
    node.onpointermove = e => { x = e.clientX; y = e.clientY; track() }
    drag.current = () => {
      clearInterval(timer)
      line?.removeAttribute('data-drop')
      node.onpointerup = node.onpointermove = node.onpointercancel = node.onlostpointercapture = null
    }
    node.onpointercancel = node.onlostpointercapture = drag.current
    node.onpointerup = e => {
      x = e.clientX; y = e.clientY; track()
      drag.current()
      if (change) actions(row, node, change)
    }
  }
  function group(state: TaskItem['state']) {
    if (!list) return
    const running = state === 'running'
    if (!list.rows.some(row => row.state === state)) {
      if (scope || !list.rows.some(row => row.actions?.includes(running ? 'start' : 'requeue'))) return
      return <section className="tc-drop" data-group={state}>
        {running ? 'Drop here to review starting a task' : 'Drop here to review stopping and requeuing'}
      </section>
    }
    return <section data-group={state}>
      <h3>{running ? 'Running' : 'Queued'} <small>{running ? list.running : list.waiting}</small></h3>
      {list.rows.filter(row => row.state === state).map(row => {
        const name = aliases.get(row.id) || title(row)
        return <article key={row.id} data-row={row.id} data-selected={(selected ?? view.locate) === row.id}>
          {!scope && row.actions?.some(a => ['move','start','requeue'].includes(a)) &&
            <button className="tc-grip" aria-label={'Move ' + name} onPointerDown={e => grip(e,row)}
              onClick={e => { if (!e.detail) actions(row,e.currentTarget) }}><GripVertical size={18} /></button>}
          <button className="tc-card" onClick={e => { restore.current = e.currentTarget; select(row.id) }}>
            <strong>{running ? row.kind === 'build' ? <Hammer size={18} /> : <PanelsTopLeft size={18} /> : row.rank && row.rank + '. '}
              {name} <small>#{row.ticket}</small></strong>
            <small>{row.urgent ? 'Urgent · ' : ''}{duration(row.elapsedMs)} · {running ? usage(row) : row.mode || 'Waiting'}</small>
            {row.reason && <small className="tc-warning">{row.reason}</small>}
            {!!row.hiddenBefore && <small>{row.hiddenBefore} hidden ahead</small>}
            {(!scope || !row.branch) && <small>{row.origin}</small>}
          </button>
          {!scope && !!row.actions?.length && <button aria-label={'Actions for ' + name} disabled={!!issue} onClick={e => actions(row,e.currentTarget)}><Ellipsis /></button>}
          {scope && row.branch && <button className="tc-source" onClick={() => navigate({ scope: { ...scope, branch: row.branch, direct: false } })}>{row.origin}</button>}
        </article>
      })}
    </section>
  }
  const showBack = selected || history.current.length
  return <dialog className="remote-dialog tc" ref={dialog} aria-labelledby="tc-title"
    onCancel={e => { e.preventDefault(); e.stopPropagation(); back() }}>
    <header>{!!showBack && <button ref={backButton} aria-label="Back" onClick={back}><ArrowLeft /></button>}
      <Activity /><h2 id="tc-title" tabIndex={-1}>{selected ? 'Task details' : 'Tasks'}</h2>
      <button aria-label="Close tasks" onClick={close}><X /></button>
    </header>
    {paused ? <p role="status">Updates paused.</p> : <>
      {issue && <div role="alert">{issue} <button onClick={() => retry(n => n + 1)}>Retry</button></div>}
      {result && <div role="status">{result} {undo && <button onClick={e => {
        const row = list?.rows.find(r => r.id === undo.id && r.state === 'waiting')
        if (row?.actions?.includes('move')) actions(row, e.currentTarget, undo.change)
        else report('Undo unavailable. The queue changed.')
        remember(undefined)
      }}>Undo</button>}</div>}
      <div className="tc-layout" data-detail={!!selected}>
        <div className="tc-list">
          <div className="tc-tools tc-tabs">
            {root && <button aria-pressed={!!scope} onClick={() => navigate({ scope: root })}>This session</button>}
            <button aria-pressed={!scope && !archive} onClick={() => navigate({})}>All sessions</button>
            <button aria-pressed={!!archive} onClick={() => navigate({archive:true})}>History</button>
          </div>
          {scope && (!!scope.branch || !!list?.branches?.length) && <select aria-label="Agent tree" value={scope.branch ?? ''}
            onChange={e => navigate({ scope: { ...root!, branch: e.target.value || undefined } })}>
            <option value="">Main + all agents</option>
            {scope.branch && !list?.branches?.some(b => b.branch === scope.branch) && <option value={scope.branch}>Selected agent</option>}
            {list?.branches?.map(b => <option key={b.branch} value={b.branch}>{b.label} · {b.running + b.waiting}</option>)}
          </select>}
          {list && !archive && <Metrics list={list} />}
          <div className="tc-scroll" ref={scroll}>
            {scope && (!!scope.branch || scope.direct || !!list?.branches?.length) && <button aria-pressed={!!scope.direct} onClick={() => navigate({ scope: { ...scope, direct: !scope.direct } })}>
              {scope.branch ? 'Direct only' : 'Main only'}</button>}
            {!list && !issue && <p role="status">Reading tasks…</p>}
            {list && archive && <section>
              <h3>All sessions <small>Newest first</small></h3>
              <label className="tc-retention">Keep history
                {list.canSetRetention ? <select aria-label="Keep history" disabled={savingDays} value={list.retentionDays}
                  onChange={async e => {
                    const days = Number(e.target.value)
                    if (days < (list.retentionDays ?? 7) && !window.confirm('Delete completed tasks older than ' + days + ' days, including saved commands and output?')) return
                    saving(true)
                    try {
                      const reply = await control(client,{kind:'retention',days})
                      report(reply.list?.retentionDays===days ? 'History retention updated.' : reply.message || 'Could not change history retention.')
                      retry(n=>n+1)
                    } catch { report('Could not confirm retention. Check the current duration.') }
                    finally { saving(false) }
                  }}>
                  {[...new Set([1,3,7,14,30,60,90,list.retentionDays ?? 7])].sort((a,b)=>a-b).map(n=><option key={n} value={n}>{n} {n===1?'day':'days'}</option>)}
                </select> : <span>{list.retentionDays} days</span>}
              </label>
              {!list.rows.length && <p>No completed tasks in this period.</p>}
              {list.rows.map(row=><article key={row.id} data-row={row.id} data-selected={selected===row.id}>
                <button className="tc-card" onClick={e=>{restore.current=e.currentTarget;select(row.id)}}>
                  <strong>{title(row)}</strong>
                  <span>{row.outcome} · {duration(row.elapsedMs)}</span>
                  <small>{row.endedAt && new Date(row.endedAt).toLocaleString()}</small>
                </button>
              </article>)}
              {list.cursor && <button onClick={()=>navigate({archive:true,cursor:list.cursor})}>Older tasks</button>}
            </section>}
            {list && !archive && <>
              {list.incomplete && <div className="tc-info"><p>{list.incomplete}</p>
                {scope && !list.rows.length && <button onClick={() => navigate({})}>View all sessions</button>}
              </div>}
              {list.notice && <small className="tc-notice">{list.notice}</small>}
              {!list.incomplete && !list.running && !list.waiting && <p>No running or queued tasks.</p>}
              {group('running')}{group('waiting')}
              {list.truncated && <p>Some tasks could not be listed.</p>}
              {list.cursor && <button onClick={() => navigate({ scope, cursor: list.cursor })}>Next page</button>}

            </>}
          </div>
        </div>
        {selected && <div className="tc-scroll tc-detail" key={selected}>
          {list && !issue && <TaskDetail id={selected} alias={aliases.get(selected)}
            rename={name => rename(previous => new Map(previous).set(selected, name))} {...{ client, scope }} manage={() => navigate({ locate: selected })}
            actions={(row, trigger, change) => actions(row, trigger, change)} />}
        </div>}
      </div>
      {sheet && !issue && <Actions sheet={sheet} client={client} close={() => edit(undefined)}
        done={(message, change) => {
          edit(undefined)
          report(message)
          remember(change ? { id: sheet.row.id, change } : undefined)
          retry(n => n + 1)
        }} />}
    </>}
  </dialog>
}
