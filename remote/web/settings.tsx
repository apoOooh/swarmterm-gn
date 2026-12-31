import { createContext, useContext, useEffect, useId, useRef, useState, type ContextType, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Minus, Plus, Settings, X } from 'lucide-react'
import { version } from '../../package.json'
import { grants, type TaskAccess } from '../../src/remote/task-access'
import type { Request, Response } from '../../src/remote/protocol'
import type { Client } from './client'
import { useDialog } from './dialog'
import { defaults, displayKey, readDisplay, textSizes } from './display-preferences'
import { reflowText } from './text-layout'
import { InstallCard } from './install-card'
import { Notifications } from './notifications'
import { useUnsaved } from './unsaved'
import './settings.css'

export const SettingsPC = createContext<{
  client?: Client; version?: string; pc?: string; alertAccounts?: Response['alertAccounts']
} | undefined>(undefined)
let prefs = defaults
let storageFailed = false
try {
  prefs = readDisplay(localStorage, () => { storageFailed = true })
} catch {
  storageFailed = true
}
function apply() {
  const root = document.documentElement
  // Keep the browser's own text and zoom preferences in the calculation.
  root.style.setProperty('--app-text', prefs.app / 16 + 'rem')
  root.style.setProperty('--chat-text', (prefs.chat ?? prefs.app) / 16 + 'rem')
  root.style.setProperty('--workspace-text', (prefs.workspaces ?? prefs.app) / 16 + 'rem')
  root.classList.toggle('compact-chat', prefs.compact)
  root.classList.toggle('chat-timestamps', prefs.timestamps)
  root.classList.toggle('less-motion', prefs.motion)
  root.classList.toggle('nowrap-live', prefs.nowrap)
}
apply()

function SizeControl({ label, value, change }: {
  label: string
  value: number
  change: (size: number) => void
}) {
  return (
    <div className="rs-range">
      <button aria-label={'Decrease ' + label} disabled={value === textSizes.min} onClick={() => change(value - 1)}>
        <Minus size={18} aria-hidden="true" />
      </button>
      <input type="range" min={textSizes.min} max={textSizes.max} step={1} value={value}
        aria-label={label} onChange={event => change(event.currentTarget.valueAsNumber)} />
      <button aria-label={'Increase ' + label} disabled={value === textSizes.max} onClick={() => change(value + 1)}>
        <Plus size={18} aria-hidden="true" />
      </button>
    </div>
  )
}

function Display() {
  const [v, set] = useState(prefs)
  function save(next: typeof prefs) {
    prefs = next
    reflowText(apply)
    set(next)
    try {
      localStorage.setItem(displayKey, JSON.stringify(next))
      storageFailed = false
    } catch {
      storageFailed = true
    }
  }
  return (
    <>
      <div className="rs-card rs-type">
        <h3>Text size</h3>
        <div className="rs-sample" aria-hidden="true">
          <div>Release review <small>Codex · Working</small></div>
          <div>The build is ready.</div>
        </div>
        <div className="rs-size-label">App text <output aria-label="App text size">{v.app}</output></div>
        <SizeControl label="App text" value={v.app} change={app => save({ ...v, app })} />
        {([['chat', 'Chat'], ['workspaces', 'Workspaces & sidebar']] as const).map(([field, label]) => (
          <div className="rs-override" key={field}>
            <div className="rs-size-label">{label} <output aria-label={label + ' text size'}>{v[field] ?? v.app}</output></div>
            <label>
              Follow app
              <input type="checkbox" aria-label={'Follow app for ' + label} checked={v[field] === undefined}
                onChange={e => save({ ...v, [field]: e.target.checked ? undefined : v.app })} />
            </label>
            {v[field] !== undefined && (
              <SizeControl label={label + ' text'} value={v[field]} change={size => save({ ...v, [field]: size })} />
            )}
          </div>
        ))}
        <button onClick={() => save({ ...v, app: defaults.app, chat: undefined, workspaces: undefined })}>
          Reset text sizes
        </button>
        {storageFailed && <p role="alert">Storage unavailable. Changes last until reload.</p>}
      </div>
      <div className="rs-card">
        <h3>This browser</h3>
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
      </div>
    </>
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
  const [tab, select] = useState(0)
  const id = useId()
  const pc = useContext(SettingsPC)
  const client = pc?.client
  const desktop = !pc ? 'offline' : typeof pc.version === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(pc.version)
    ? 'v' + pc.version : 'unknown'
  const ref = useDialog(trigger, 'h2', '.rail-edge button, .pane-handle, .session-more')
  return (
    <dialog ref={ref} className="remote-dialog rs-dialog" aria-label="Settings"
      onCancel={event => {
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
      <div className="rs-tabs" role="tablist" aria-label="Settings">
        {['General', 'Notifications'].map((label, index) => (
          <button key={label} role="tab" id={id + '-tab-' + index} aria-selected={tab === index}
            tabIndex={tab === index ? 0 : -1} aria-controls={id + '-panel-' + index}
            onClick={() => select(index)}
            onKeyDown={event => {
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? 1 :
                event.key === 'ArrowLeft' || event.key === 'ArrowRight' ? 1 - index : undefined
              if (next === undefined) return
              event.preventDefault()
              select(next)
              document.getElementById(id + '-tab-' + next)?.focus()
            }}>{label}</button>
        ))}
      </div>
      <div className="rs-content" role="tabpanel" tabIndex={0} hidden={tab !== 0}
        id={id + '-panel-0'} aria-labelledby={id + '-tab-0'}>
        <Display />
        <InstallCard />
        {client ? (
          <Desktop client={client} />
        ) : (
          <p>Connect to an updated SwarmTerm desktop to manage task permissions and Windows startup.</p>
        )}
      </div>
      <div className="rs-content" role="tabpanel" tabIndex={0} hidden={tab !== 1}
        id={id + '-panel-1'} aria-labelledby={id + '-tab-1'}>
        <Notifications />
      </div>
    </dialog>
  )
}
const OpenSettings = createContext<((button: HTMLButtonElement) => void) | undefined>(undefined)

// Rotating a tablet can replace the drawer with a rail. Keep the dialog
// and its drafts alive above both layouts until the user closes it.
export function SettingsScope({ value, children }: { value?: ContextType<typeof SettingsPC>; children: ReactNode }) {
  const [trigger, open] = useState<HTMLButtonElement>()
  return (
    <SettingsPC.Provider value={value}>
      <OpenSettings.Provider value={open}>{children}</OpenSettings.Provider>
      {trigger && createPortal(<Sheet trigger={trigger} close={() => open(undefined)} />, document.body)}
    </SettingsPC.Provider>
  )
}

export function SettingsButton({ icon = false }: { icon?: boolean }) {
  const open = useContext(OpenSettings)
  return (
    <button className="rs-open" title="Settings" aria-label="Settings" aria-haspopup="dialog"
      onClick={e => open?.(e.currentTarget)}>
      <Settings size={19} aria-hidden="true" />
      {!icon && <b>Settings</b>}
    </button>
  )
}
