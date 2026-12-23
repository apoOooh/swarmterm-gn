import { ListChecks, X } from 'lucide-react'
import { useEffect, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { useModalFocus } from '@/components/ui/use-modal-focus'
import { taskDetail, type TaskSnapshot } from '@/lib/tasks'
import { selectFocusedTerminalId, useAppStore } from '@/store/app-store'
import { actionStyle, TaskOptions } from './TaskOptions'
import { TaskApprovals, useTaskInbox } from './TaskApprovals'
import { manageTasks, tasksSnapshot } from '@/tauri/tasks'

/** One request at a time. Never leave a polling interval behind a closed dialog. */
function TaskDialog({ close }: { close: () => void }): ReactElement {
  const root = useModalFocus(true, close, selectFocusedTerminalId(useAppStore.getState()))
  const count = useTaskInbox().offers.length
  const [tab, select] = useState(count ? 'Approvals' : 'Queue')
  const [confirm, ask] = useState('')
  const [pending, setPending] = useState('')
  const [notice, notify] = useState('')
  const control = async (id: string, action: 'cancel' | 'abort'): Promise<void> => {
    if (pending) return
    setPending(id)
    ask('')
    notify('')
    try {
      await manageTasks({ op: 'control', id, action })
      notify('Request acknowledged for ' + id)
    } catch (reason) { notify(String(reason)) }
    finally { setPending('') }
  }
  const [snapshot, setSnapshot] = useState<TaskSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let disposed = false
    let pending = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async (): Promise<void> => {
      if (disposed || pending) return
      clearTimeout(timer)
      pending = true
      try {
        const next = await tasksSnapshot()
        if (disposed) return
        if (next.version !== 1) throw new Error('Unsupported task queue format')
        setSnapshot(next)
        setError(null)
      } catch (reason) {
        if (!disposed) setError(String(reason))
      } finally {
        pending = false
        if (!disposed && !document.hidden) timer = setTimeout(refresh, 2000)
      }
    }
    const onVisibilityChange = (): void => {
      if (document.hidden) clearTimeout(timer)
      else void refresh()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    void refresh()
    return () => {
      disposed = true
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])

  const entries = snapshot?.entries ?? []
  const running = entries.filter((entry) => entry.state === 'running').length
  const now = Date.now()
  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/50" onMouseDown={close}>
      <div
        ref={root}
        role="dialog"
        aria-modal="true"
        aria-label="Tasks"
        data-queue-id={snapshot?.queueId}
        className="theme-elevated flex max-h-[85vh] w-[640px] max-w-[94vw] flex-col overflow-hidden rounded-lg border border-border bg-card text-sm text-foreground shadow-lg"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-border px-4 py-3">
          <ListChecks className="h-4 w-4" aria-hidden="true" />
          <h2 className="font-semibold">Tasks</h2>
          {snapshot && !error && (
            <span className="text-xs text-muted-foreground" role="status">
              {running} running · {entries.length - running} waiting
            </span>
          )}
          <button type="button" aria-label="Close Tasks" onClick={close}
            className="ml-auto rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground">
            <X className="h-4 w-4" />
          </button>
        </div>
        <nav className="flex flex-wrap gap-2 border-b border-border p-2" aria-label="Task views">
          {['Queue', 'History', 'CPU pool', 'Approvals'].map(name =>
            <button key={name} aria-pressed={tab === name} className={actionStyle + ' aria-pressed:bg-accent'}
              onClick={() => { select(name); ask(''); notify('') }}>{name}{name === 'Approvals' && count > 0 && ' (' + count + ')'}</button>)}
        </nav>
        {tab === 'Approvals' ? <TaskApprovals /> : tab !== 'Queue' ? <TaskOptions key={tab} history={tab === 'History'} /> : <>
        {snapshot?.pool && <p className="px-4 pt-2 text-xs text-muted-foreground">
          {snapshot.pool.free}/{snapshot.pool.total} cores free · shared cap {snapshot.pool.maxShare} · solo cap {snapshot.pool.loneShare}
          {snapshot.pool.availableBytes != null && ' · ' + (snapshot.pool.availableBytes / 2 ** 30).toFixed(1) + ' GiB available'}
        </p>}
        {notice && <p role="status" className="break-all px-4 py-2 text-xs">{notice}</p>}
        {error && (
          <p role="alert" className="break-words px-4 py-3 text-xs text-destructive">
            {snapshot ? 'Showing the last known queue. ' : 'Queue unavailable. '}{error}
          </p>
        )}
        {!snapshot && !error && <p className="p-5 text-muted-foreground">Reading the queue…</p>}
        {snapshot && !error && entries.length === 0 && (
          <div className="px-4 py-8 text-center">
            <p className="font-medium">The queue is empty</p>
            <p className="mt-1 text-xs text-muted-foreground">Builds and tests started with the task runner appear here.</p>
          </div>
        )}
        <ol className="min-h-0 divide-y divide-border overflow-auto">
          {entries.map((entry) => (
            <li key={entry.id} data-task-id={entry.id} className="space-y-1 px-4 py-3">
              <div className="flex items-center gap-2 text-xs">
                <span className="font-semibold capitalize">{entry.kind}</span>
                <span className="font-mono text-muted-foreground">PID {entry.pid}</span>
                {entry.urgent && <span>Urgent</span>}
                <span className="ml-auto text-muted-foreground">{entry.priority}</span>
                <span className="rounded bg-muted px-2 py-0.5 font-medium capitalize">{entry.state}</span>
              </div>
              <p className="truncate text-sm" title={entry.cwd}>{entry.cwd}</p>
              <p className="text-xs tabular-nums text-muted-foreground">{taskDetail(entry, now)}</p>
              <p className="text-xs text-muted-foreground">
                {entry.physicalCores ?? 0} physical cores{entry.noRebalance && ' · fixed P cores'}
                {entry.estimateGb != null && ' · estimate ' + entry.estimateGb.toFixed(1) + ' GiB'}
                {entry.peakBytes != null && ' · peak ' + Math.round(entry.peakBytes / 1048576) + ' MiB'}
              </p>
              {entry.label && <p className="break-all text-xs">{entry.label}</p>}
              {entry.waitReason && <p>Waiting · {entry.waitReason}</p>}
              {!!entry.tuningFailures && <p role="alert">Resource adjustment failed {entry.tuningFailures} times.</p>}
              {entry.pending || pending === entry.id ? <p>Request pending…</p> :
                entry.state === 'waiting' ?
                  <button disabled={!!error || !!pending} className={actionStyle} onClick={() => void control(entry.id, 'cancel')}>Cancel queued task</button>
                : confirm === entry.id ? <div className="space-y-2 break-all text-xs">
                  <p>Stop task {entry.id} in {entry.cwd} and its child processes? Output may be incomplete.</p>
                  <button className={actionStyle} onClick={() => ask('')}>Keep running</button>{' '}
                  <button disabled={!!error || !!pending} className={actionStyle} onClick={() => void control(entry.id, 'abort')}>Confirm abort</button>
                </div> : <button disabled={!!error || !!pending} className={actionStyle} onClick={() => ask(entry.id)}>Abort…</button>}
            </li>
          ))}
        </ol>
        <div className="border-t border-border px-4 py-3 text-xs text-muted-foreground">
          {snapshot?.stagingFailed ? <p role="alert">
            The runner could not start in the last pane. Check local app data permissions or repair Swarmterm, then open a new pane.
          </p> : <>
          <p>For task runner options, use PowerShell in a new pane.</p>
          <code className="mt-1 block select-text text-foreground">&amp; $env:SWARMTERM_TASK_RUNNER -Help</code>
          <p className="mt-1 select-text">Agent guidance · $env:SWARMTERM_TASK_HELP</p>
          {['build', 'test'].map(kind => {
            const command = '& $env:SWARMTERM_TASK_RUNNER -Kind ' + kind + ' -MaxRunMinutes 30 -Run "npm ' + (kind === 'build' ? 'run build' : 'test') + '"'
            return <button key={kind} title={command} className={actionStyle + ' mr-2 mt-2'} onClick={() =>
              void navigator.clipboard.writeText(command).then(() => notify('Copied ' + kind + ' example'), () => notify(command))
            }>Copy {kind} example</button>
          })}
          </>}
        </div>
        </>}
      </div>
    </div>
  )
}

export function TasksButton({ settings = false }: { settings?: boolean } = {}): ReactElement {
  const [open, setOpen] = useState(false)
  const count = useTaskInbox().offers.length
  const pending = count + (count === 1 ? ' task awaiting approval' : ' tasks awaiting approval')
  return (
    <>
      <button
        type="button"
        data-tauri-drag-region="false"
        aria-label="Tasks"
        aria-description={count ? pending : undefined}
        title={count ? pending : 'Tasks — view running and queued builds and tests'}
        onClick={() => setOpen(true)}
        className={settings ? actionStyle : "relative mr-1 flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"}
      >
        {settings ? 'Open Tasks' : <ListChecks className="h-4 w-4" />}
        {count > 0 && <span role="status" className={settings ? 'ml-2' : 'absolute -right-1 -top-0.5 min-w-4 rounded-full bg-primary px-1 text-[10px] font-semibold leading-4 text-primary-foreground'}>
          {settings ? pending : <><span aria-hidden="true">{count}</span><span className="sr-only">{pending}</span></>}
        </span>}
      </button>
      {open && createPortal(<TaskDialog close={() => setOpen(false)} />, document.body)}
    </>
  )
}
