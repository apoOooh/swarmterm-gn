import { useLayoutEffect, useState } from 'react'
import type { TaskAction, TaskChange, TaskControlResponse, TaskItem, TaskList } from '../../src/remote/task-control-protocol'
import type { Client } from './client'
import { control, duration, title, usage } from './task-data'
import { useDialog } from './dialog'

const labels: Record<TaskAction, string> = {
  start: 'Start now', move: 'Move in queue', abort: 'Abort', cancel: 'Cancel waiting task',
  normal: 'Return to normal priority', urgent: 'Make urgent', cores: 'Adjust cores', requeue: 'Stop & requeue',
}

export function move(row: TaskItem, target: TaskItem, after: boolean): TaskChange {
  return after ? { action: 'move', previous: target.id, next: target.next === row.id ? row.next : target.next }
    : { action: 'move', next: target.id, previous: target.previous === row.id ? row.previous : target.previous }
}

export type ActionSheet = { row: TaskItem; change?: TaskChange; trigger: HTMLButtonElement; list: TaskList }

export function Actions({ sheet, client, done, close }: {
  sheet: ActionSheet; client: Client; done: (message: string, undo?: TaskChange) => void; close: () => void
}) {
  const { row, list, trigger } = sheet
  const dialog = useDialog(trigger, 'h2')
  const [change, select] = useState(sheet.change)
  const [preview, review] = useState<TaskControlResponse['preview']>()
  const [message, report] = useState('')
  const [cross, confirm] = useState(false)
  const [operation, submit] = useState('')
  const [position, setPosition] = useState('')
  const band = list.rows.filter(r => r.state === 'waiting' && r.urgent === row.urgent)
  const [locating, locate] = useState(false)
  const at = band.findIndex(r => r.id === row.id)

  const can = (action: TaskAction) => row.actions?.includes(action)
  const action = change?.action
  const cores = change?.cores
  const min = row.minimum ?? 1
  const max = row.maximum ?? list.physicalCapacity
  const valid = cores == null || (Number.isInteger(cores) && cores >= min && max != null && cores <= max)
  const destructive = action === 'abort' || action === 'requeue' || action === 'cancel'
  function choose(next?: TaskChange) {
    review(undefined)
    confirm(false)
    report('')
    select(next)
  }
  useLayoutEffect(() => {
    if (!change || !valid) return
    let stale = false
    const timer = window.setTimeout(async () => {
      const result = await control(client, { kind: 'preview', id: row.id, revision: list.revision, change })
      if (stale) return
      review(result.preview)
      report(result.preview ? '' : result.message || 'Preview unavailable')
    }, 140)
    return () => { stale = true; clearTimeout(timer) }
  }, [change, client, list.revision, row.id, valid])
  useLayoutEffect(() => {
    if (!operation || !preview?.previewId) return
    let stop = false
    let timer: number
    async function reconcile(result: TaskControlResponse, attempts: number) {
      if (stop) return
      const { status, message } = result
      if ((!status || ['accepted','applying','unknown'].includes(status)) && attempts < (status==='unknown'||!status ? 10 : 34)) {
        report(status || 'Checking operation…')
        timer = window.setTimeout(async () => reconcile(await control(client,
          { kind: 'status', operationId: operation }), attempts + 1), 1000)
        return
      }
      done(message || (status==='applying'||status==='accepted' ? 'Result unconfirmed. Check Tasks.' : status) || 'Unknown result. Check the latest reading.', status === 'applied' && action === 'move'
        ? { action, previous: row.previous, next: row.next } : undefined)
    }
    const previewId = preview.previewId
    queueMicrotask(async () => {
      if (!stop) await reconcile(await control(client, { kind: 'commit', previewId, operationId: operation, crossSession: cross }), 0)
    })
    return () => { stop = true; clearTimeout(timer) }
    // The operation captures this render's reviewed snapshot.
  }, [operation])
  async function findPosition(rank?: number) {
    if (locating) return
    locate(true)
    const seen = new Set<string>()
    let cursor: string | undefined
    do {
      const result = await control(client, { kind: 'list', cursor })
      if (!result.list || result.list.revision !== list.revision) {
        report('The queue changed. Close this menu and try again.')
        locate(false)
        return
      }
      const target = result.list.rows.find(r => r.state === 'waiting' && r.urgent === row.urgent &&
        (rank == null ? !r.previous : r.rank === rank))
      if (target && target.id !== row.id) {
        choose(move(row, target, (target.rank ?? 0) > (row.rank ?? 0)))
        locate(false)
        return
      }
      cursor = result.list.cursor
      if (!cursor || seen.has(cursor)) break
      seen.add(cursor)
    } while (true)
    locate(false)
    report('Choose another position within the same priority group.')
  }
  const runNext = can('move') && (row.previous || at > 0) &&
    <button disabled={locating} onClick={() => findPosition()}>Run next</button>
  return <dialog ref={dialog} className="remote-dialog tc tc-sheet" aria-labelledby="tc-action"
    onCancel={event => { event.preventDefault(); event.stopPropagation(); if (!operation) close() }}>
    <div className="tc-scroll">
      <h2 id="tc-action" tabIndex={-1}>{cross ? 'Confirm cross-session changes' : action ? labels[action] : 'Task actions'}</h2>
      <p>{title(row)} #{row.ticket}{row.origin && ' · '+row.origin} · {duration(row.elapsedMs)}</p>
      <small>{usage(row)}</small>
      {!action && <>
        {!can('move') && row.restrictions?.move && <p>Move in queue · {row.restrictions.move}</p>}
        {can('move') && <article>
          {runNext}
          {(at > 0 || row.previous) && <button disabled={locating} onClick={() => at > 0 ? choose(move(row, band[at - 1], false)) : findPosition(Number(row.rank) - 1)}>Move up</button>}
          {(band[at + 1] || row.next) && <button disabled={locating} onClick={() => band[at + 1] ? choose(move(row, band[at + 1], true)) : findPosition(Number(row.rank) + 1)}>Move down</button>}
          <div className="tc-tools">
            <input type="number" aria-label="Global position" placeholder="Position" value={position} onChange={e => setPosition(e.target.value)} />
            <button disabled={locating || !Number.isInteger(Number(position)) || Number(position) < 1 || Number(position) > list.waiting} onClick={() => findPosition(Number(position))}>Move to position</button>
          </div>
          <small>Choose a global position in the same priority group.</small>
        </article>}
        {(['start', row.urgent ? 'normal' : 'urgent', 'cores', 'requeue', 'abort', 'cancel'] as TaskAction[]).map(key =>
          can(key) ? <button key={key} onClick={() => choose({ action: key, cores: key === 'cores' ? row.target ?? null : undefined })}>
            {labels[key]}</button> : row.restrictions?.[key] && <p key={key}>{labels[key]} · {row.restrictions[key]}</p>)}
        {!row.actions?.length && <p>Read only. This owner or device does not allow changes.</p>}
        {row.state === 'running' && !can('requeue') && !row.restrictions?.requeue &&
          <p>Stop & requeue requires an enrolled restartable owner and permission.</p>}
      </>}
      {action === 'requeue' && <p className="tc-warning">All progress will be lost. Restarting from the beginning may repeat actions or overwrite results.</p>}
      {action === 'abort' && <p className="tc-warning">Stop this process and its children? Unsaved progress may be lost.</p>}
      {(action === 'cores' || action === 'start' && row.mode !== 'fixed' && max != null) && !cross && !operation && <>
        <div className="tc-tools">
          <button aria-pressed={cores == null} onClick={() => choose({ action, cores: null })}>{action === 'start' ? row.target ? 'Keep grant' : 'Suggested grant' : 'Auto'}</button>
          <button aria-pressed={cores != null} disabled={!max} onClick={() => choose({ action, cores: Math.max(min, row.target ?? row.cores ?? min) })}>Manual</button>
        </div>
        {cores != null && <div className="tc-tools">
          <button aria-label="Decrease" disabled={cores <= min} onClick={() => choose({ action, cores: cores - 1 })}>−</button>
          <input type="number" aria-label="Requested cores" min={min} max={max} value={cores || ''}
            onChange={e => choose({ action, cores: Number(e.target.value) })} />
          <button aria-label="Increase" disabled={!max || cores >= max} onClick={() => choose({ action, cores: cores + 1 })}>+</button>
        </div>}
        <small>Requested · {min}–{max ?? '?'} physical cores. Running programs keep their thread settings.</small>
      </>}
      {preview && <article><h3>Proposed changes</h3>
        {preview.impact.map((line,i) => <p key={i}>{line}</p>)}
        {preview.blocked && <p className="tc-warning">{preview.blocked}</p>}
        {preview.blocked && action === 'start' && runNext}
        {preview.crossSession && <p className="tc-warning">This affects other sessions or unknown owners.</p>}
      </article>}
      <p role="status">{message || (action && valid && !preview ? 'Checking impact…' : '')}</p>
    </div>
    <footer className="tc-tools">
      <button disabled={!!operation} onClick={close}>Cancel</button>
      {action && <button className={destructive ? 'tc-danger' : 'tc-primary'}
        disabled={!!operation || !preview?.previewId || !!preview.blocked || !valid}
        onClick={() => preview?.crossSession && !cross ? confirm(true) : submit(crypto.randomUUID())}>
        {cross ? 'Confirm across sessions' : preview?.crossSession ? 'Review impact' : 'Confirm · ' + labels[action]}</button>}
    </footer>
  </dialog>
}
