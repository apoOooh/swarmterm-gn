import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Settings, X } from 'lucide-react'
import { version } from '../../package.json'
import { grants, type TaskAccess } from '../../src/remote/task-access'
import type { Request, Response } from '../../src/remote/protocol'
import type { Client } from './client'
import { useDialog } from './dialog'
import { InstallCard } from './install-card'
import { Notifications } from './notifications'
import { useUnsaved } from './unsaved'
import './settings.css'

export const SettingsPC = createContext<{ client?: Client; version?: string } | undefined>(undefined)
const key = 'swarmterm.display.v1'
const defaults = { size: 'Default', compact: false, timestamps: false, motion: false, nowrap: false }
let prefs = { ...defaults }
try {
  const v = JSON.parse(localStorage.getItem(key) || '{}')
  prefs = {
    size: ['Default', 'Large', 'Larger'].includes(v.size) ? v.size : 'Default',
    compact: v.compact === true,
    timestamps: v.timestamps === true,
    motion: v.motion === true,
    nowrap: v.nowrap === true,
  }
} catch {
  /* Session only */
}
function apply() {
  const root = document.documentElement
  root.dataset.reading = prefs.size
  root.classList.toggle('compact-chat', prefs.compact)
  root.classList.toggle('chat-timestamps', prefs.timestamps)
  root.classList.toggle('less-motion', prefs.motion)
  root.classList.toggle('nowrap-live', prefs.nowrap)
}
apply()

function Display() {
  const [v, set] = useState(prefs)
  const [failed, warn] = useState(false)
  function save(next: typeof prefs) {
    prefs = next
    apply()
    set(next)
    try {
      localStorage.setItem(key, JSON.stringify(next))
      warn(false)
    } catch {
      warn(true)
    }
  }
  return (
    <div className="rs-card">
      <h3>This browser</h3>
      <label>
        Chat text size
        <select value={v.size} onChange={(e) => save({ ...v, size: e.target.value })}>
          {['Default', 'Large', 'Larger'].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </label>
      {(
        [
          ['compact', 'Compact chat spacing'],
          ['timestamps', 'Show message timestamps'],
          ['motion', 'Reduce motion'],
          ['nowrap', 'Scroll long live lines horizontally'],
        ] as const
      ).map(([field, label]) => (
        <label key={field}>
          {label}
          <input type="checkbox" checked={v[field]} onChange={() => save({ ...v, [field]: !v[field] })} />
        </label>
      ))}
      <button onClick={() => save({ ...defaults })}>Reset display preferences</button>
      {failed && <p role="alert">Storage unavailable. Changes last until reload.</p>}
    </div>
  )
}

type Data = NonNullable<Response['settings']>
function Desktop({ client }: { client: Client }) {
  const [data, set] = useState<Data>()
  const [draft, edit] = useState<TaskAccess>()
  useUnsaved(!!draft)
  const [error, fail] = useState('')
  const [sending, send] = useState(false)
  const lock = useRef<'read'|'write'|undefined>(undefined)
  const sequence = useRef(0)
  const keys = Object.keys(grants) as (keyof TaskAccess)[]
  async function run(change?: Request['change'] | 'cancel') {
    if (lock.current === 'write' || (lock.current && !change)) return
    const turn = ++sequence.current
    lock.current = change ? 'write' : 'read'
    if (change) send(true)
    try {
      const r = await client.request(
        !change
          ? { op: 'settings.get' }
          : change === 'cancel'
            ? { op: 'settings.cancel', revision: data?.revision }
            : {
                op: 'settings.request',
                change,
                revision: data?.revision,
                permissions: change === 'tasks' ? draft : undefined,
              },
      )
      if (turn !== sequence.current) return
      if (!r.settings || r.error) throw Error()
      set(r.settings)
      if (change) edit(undefined)
      fail('')
    } catch {
      if (turn !== sequence.current) return
      fail('Could not confirm PC settings. Refresh before retrying.')
    } finally {
      if (turn === sequence.current) {
        lock.current = undefined
        send(false)
      }
    }
  }
  useEffect(() => {
    void run()
    const timer = setInterval(() => {
      if (!document.hidden) void run()
    }, 3000)
    return () => clearInterval(timer)
  }, [client])
  const s = data?.boot
  const disabled = !!(sending || error || data?.busy || data?.pending)
  const values = draft ?? data?.permissions
  return (
    <>
      <div className="rs-card">
        <h3>Connected PC</h3>
        <p>Changes require approval in SwarmTerm on the PC within two minutes.</p>
        <div role="status">
          {error ||
            (!data
              ? 'Connecting…'
              : data.pending
                ? 'Waiting for PC approval · ' +
                  (data.pending === 'tasks' ? 'Task permissions' : data.pending)
                : data.busy
                  ? 'Updating…'
                  : data.result)}
        </div>
        {error && <button onClick={() => void run()}>Refresh</button>}
        {data?.pending && (
          <button disabled={sending} onClick={() => void run('cancel')}>
            Cancel request
          </button>
        )}
        {data && (
          <>
            <h4>Remote before Windows sign-in</h4>
            <strong>
              {!s
                ? 'Status unavailable'
                : s.enabled
                  ? s.running
                    ? 'On · Running'
                    : 'On · Stopped'
                  : s.installed || s.running
                    ? 'Setup incomplete'
                    : 'Off'}
            </strong>
            {s?.ready != null && <p>{s.ready ? 'Local checks passed' : 'Readiness checks failed'}</p>}
            <p>
              Allows paired phones to run commands after a restart before you sign in. Removing the service
              may end background sessions. Windows may ask for administrator approval.
            </p>
            {s && (
              <div className="rs-actions">
                <button disabled={disabled} onClick={() => void run(s.enabled ? 'check' : 'enable')}>
                  {s.enabled ? 'Request readiness check' : s.installed ? 'Request repair' : 'Request enable'}
                </button>
                {(s.enabled || s.installed || s.running) && (
                  <button disabled={disabled} onClick={() => void run('disable')}>
                    Request disable
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </div>
      {data && values && (
        <div className="rs-card">
          <h3>Task permissions</h3>
          <p>Applies to this pairing across all workspaces. Saving reconnects the phone.</p>
          {keys.map((k) => (
            <label key={k}>
              {grants[k]}
              <input
                type="checkbox"
                checked={values[k]}
                disabled={disabled}
                onChange={() => edit({ ...values, [k]: !values[k] })}
              />
            </label>
          ))}
          <button
            disabled={disabled || !keys.some((k) => values[k] !== data.permissions[k])}
            onClick={() => void run('tasks')}
          >
            Request permission changes
          </button>
          {draft && <button onClick={() => edit(undefined)}>Discard edits</button>}
          {data.pending && <p>Waiting for PC approval</p>}
        </div>
      )}
    </>
  )
}
function Sheet({ trigger, close }: { trigger: HTMLButtonElement; close: () => void }) {
  const pc = useContext(SettingsPC)
  const client = pc?.client
  const desktop = !pc ? 'offline' : typeof pc.version === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(pc.version)
    ? 'v' + pc.version : 'unknown'
  const ref = useDialog(trigger, 'h2')
  return (
    <dialog ref={ref} className="remote-dialog rs-dialog" aria-label="Settings"
      onCancel={event => {
        // A portal still bubbles through the underlying drawer or sheet.
        event.stopPropagation()
        close()
      }}>
      <div className="rs-head">
        <h2 tabIndex={-1}>Settings</h2>
        <div className="rs-version" aria-label="Swarmterm versions">
          <span>Web v{version}</span>
          <span>Desktop {desktop}</span>
        </div>
        <button aria-label="Close settings" onClick={close}>
          <X size={20} />
        </button>
      </div>
      <div className="rs-content">
        <Display />
        <InstallCard />
        <Notifications />
        {client ? (
          <Desktop client={client} />
        ) : (
          <p>Connect to an updated SwarmTerm desktop to manage task permissions and Windows startup.</p>
        )}
      </div>
    </dialog>
  )
}
export function SettingsButton({ icon = false }: { icon?: boolean }) {
  const [trigger, open] = useState<HTMLButtonElement>()
  return (
    <>
      <button
        className="rs-open"
        title="Settings"
        aria-label="Settings"
        onClick={(e) => open(e.currentTarget)}
      >
        <Settings size={19} aria-hidden="true" />
        {!icon && <b>Settings</b>}
      </button>
      {trigger && createPortal(<Sheet trigger={trigger} close={() => open(undefined)} />, document.body)}
    </>
  )
}
