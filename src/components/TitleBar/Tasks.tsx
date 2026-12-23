import { ListChecks, X } from 'lucide-react'
import { useEffect, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { useModalFocus } from '@/components/ui/use-modal-focus'
import { taskDetail, type TaskSnapshot } from '@/lib/tasks'
import { selectFocusedTerminalId, useAppStore } from '@/store/app-store'
import { tasksSnapshot } from '@/tauri/tasks'

/** One request at a time. Never leave a polling interval behind a closed dialog. */
function TaskDialog({ close }: { close: () => void }): ReactElement {
  const root = useModalFocus(true, close, selectFocusedTerminalId(useAppStore.getState()))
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onMouseDown={close}>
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
            </li>
          ))}
        </ol>
        <div className="border-t border-border px-4 py-3 text-xs text-muted-foreground">
          {snapshot?.stagingFailed ? <p role="alert">
            The runner could not start in the last pane. Check local app data permissions or repair Swarmterm, then open a new pane.
          </p> : <>
          <p>For task runner options, use PowerShell in a new pane.</p>
          <code className="mt-1 block select-text text-foreground">&amp; $env:SWARMTERM_TASK_RUNNER -Help</code>
          </>}
        </div>
      </div>
    </div>
  )
}

export function TasksButton(): ReactElement {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        data-tauri-drag-region="false"
        aria-label="Tasks"
        title="Tasks — view running and queued builds and tests"
        onClick={() => setOpen(true)}
        className="mr-1 flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        <ListChecks className="h-4 w-4" />
      </button>
      {open && createPortal(<TaskDialog close={() => setOpen(false)} />, document.body)}
    </>
  )
}
