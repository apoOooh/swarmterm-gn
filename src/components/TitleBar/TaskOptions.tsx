import { useEffect, useState, type ReactElement } from 'react'
import { manageTasks } from '@/tauri/tasks'
import type { TaskSettings } from '@/lib/tasks'

export const actionStyle = 'rounded border border-border px-2 py-1 text-xs hover:bg-accent disabled:opacity-50'
const field = 'block w-full rounded border border-border bg-card px-2 py-1 text-sm'

export function TaskOptions({ history }: { history: boolean }): ReactElement {
  const [lines, setLines] = useState<string[]>()
  const [config, setConfig] = useState<TaskSettings>()
  const [revision, refresh] = useState(0)
  const [error, fail] = useState('')
  const [pending, setPending] = useState(false)
  useEffect(() => {
    let disposed = false
    fail('')
    setPending(true)
    const request = history
      ? manageTasks<string[]>({ op: 'history' }).then(data => { if (!disposed) setLines(data) })
      : manageTasks<TaskSettings>({ op: 'settings' }).then(data => { if (!disposed) setConfig(data) })
    void request.catch(e => { if (!disposed) fail(String(e)) })
      .finally(() => { if (!disposed) setPending(false) })
    return () => { disposed = true }
  }, [history, revision])
  const save = async (request: Parameters<typeof manageTasks>[0]): Promise<void> => {
    if (pending) return
    fail('')
    setPending(true)
    try {
      await manageTasks(request)
      setConfig(undefined)
      refresh(r => r + 1)
    } catch (e) {
      fail(String(e))
      setPending(false)
    }
  }
  return <div className="min-h-0 space-y-3 overflow-auto p-4 text-xs">
    <button className={actionStyle} disabled={pending} onClick={() => refresh(r => r + 1)}>Refresh</button>
    {pending && <span role="status"> Working…</span>}
    {error && <p role="alert" className="break-all text-destructive">{error}</p>}
    {history && lines && <pre className="select-text whitespace-pre-wrap break-all">{lines.join('\n') || 'No recent task events'}</pre>}
    {!history && error && !config && <div className="space-y-2">
      <p>Once all tasks are stopped, reset invalid CPU settings. Disable legacy sharing first if enabled.</p>
      <button disabled={pending} className={actionStyle} onClick={() => void save({ op: 'configure', policy: {
        version: 1, fingerprint: '', reservedCpus: null, maxShare: null, loneShare: null, previewCommands: false,
      } })}>Reset to automatic</button>
      <form onSubmit={e => { e.preventDefault(); void save({ op: 'disable' }) }}>
        <label><input type="checkbox" required /> All legacy writers are paused and both queues drained.</label>
        <button disabled={pending} className={actionStyle}>Disable legacy sharing</button>
      </form>
    </div>}
    {!history && config && <PoolForm key={revision} config={config} busy={pending} save={save} />}
  </div>
}

function PoolForm({ config, busy, save }: {
  config: TaskSettings; busy: boolean; save: (request: Parameters<typeof manageTasks>[0]) => Promise<void>
}): ReactElement {
  const { location, pool, policy, binding } = config
  return <fieldset disabled={busy} className="min-w-0 space-y-3">
    <p className="select-text break-all">Local state · {location}</p>
    <p>{pool.total} usable cores · {pool.pCores} performance cores · {pool.share} per task
      {pool.recovering && ' · Recovering queue'}</p>
    <p>Desktop CPUs · {pool.reservedCpus.join(', ') || 'none'}<br />
      Task CPUs · {pool.units.flat().join(', ')}<br />
      Excluded CPUs · {pool.excludedCpus.join(', ') || 'none'} · Excluded groups · {pool.excludedGroups.join(', ') || 'none'}</p>
    <form className="space-y-3" onSubmit={event => {
      event.preventDefault()
      const data = new FormData(event.currentTarget)
      const cpus = String(data.get('cpus')).trim()
      void save({ op: 'configure', policy: {
        version: 1, fingerprint: pool.fingerprint,
        reservedCpus: cpus ? cpus.split(',').map(Number) : null,
        maxShare: Number(data.get('max')) || null, loneShare: Number(data.get('lone')) || null,
        previewCommands: data.has('preview'),
      } })
    }}>
      <p>Leave fields blank for automatic allocation.</p>
      <label className="block">Desktop CPU IDs, comma separated
        <input className={field} name="cpus" pattern="[0-9]+( *, *[0-9]+)*" defaultValue={policy.reservedCpus?.join(', ')} /></label>
      <div className="flex gap-3">
        <label>Shared cap in cores<input className={field} name="max" type="number" min="1" defaultValue={policy.maxShare ?? ''} placeholder={String(pool.maxShare)} /></label>
        <label>Solo cap in cores<input className={field} name="lone" type="number" min="1" defaultValue={policy.loneShare ?? ''} placeholder={String(pool.loneShare)} /></label>
      </div>
      <label className="block"><input type="checkbox" name="preview" defaultChecked={policy.previewCommands} /> Store command previews in queue events. Arguments may expose secrets.</label>
      <p>Task history separately saves verbatim commands and recent output on this PC for seven days by default. Change retention in remote Tasks → History.</p>
      <button className={actionStyle}>Save settings</button>{' '}
      <button type="button" className={actionStyle} onClick={() => void save({ op: 'configure', policy: {
        version: 1, fingerprint: '', reservedCpus: null, maxShare: null, loneShare: null, previewCommands: false,
      } })}>Reset to automatic</button>
    </form>
    <h3 className="border-t border-border pt-3 font-semibold">Legacy heavy.ps1 compatibility</h3>
    <p>Pause all writers before changing compatibility. Legacy scripts may record complete commands.
      Every writer must use the exact approved workspace v1 CPU mapping, including writers with a lock directory override. There is no automatic fallback.
      An external queue reset can cause old writers to lose claims.</p>
    <form className="space-y-2" onSubmit={event => {
      event.preventDefault()
      const data = new FormData(event.currentTarget)
      void save(binding ? { op: 'disable' } : { op: 'enroll', directory: String(data.get('directory')), script: String(data.get('script')), confirmed: true })
    }}>
      {binding ? <p className="select-text break-all">{binding.directory}<br />{binding.script}<br />SHA-256 · {binding.digest}</p> : <>
        <label className="block">Queue directory<input className={field} name="directory" required /></label>
        <label className="block">Full heavy.ps1 path<input className={field} name="script" required /></label>
      </>}
      <label className="block"><input type="checkbox" required /> I have paused all writers and verified the paths and the mapping of all writers, including overrides.</label>
      <button className={actionStyle}>{binding ? 'Disable compatibility' : 'Enable compatibility'}</button>
    </form>
  </fieldset>
}
