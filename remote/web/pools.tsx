import { useRef, useState } from 'react'
import { ArrowDown, ArrowUp, X } from 'lucide-react'
import {
  POOL_RISK_TEXT, POOL_THRESHOLD_DEFAULT, POOL_WEEKLY_THRESHOLD_DEFAULT, POOL_THRESHOLD_MIN, POOL_THRESHOLD_MAX,
  addMember, moveMember, removeMember, validateDraft, type PoolMember,
} from '../../src/lib/account-pool-edit'
import {
  MAX_ALIAS_LENGTH, type LaunchAgent, type PoolCommand, type RemotePool, type Response,
} from '../../src/remote/protocol'
import { unknownDelivery } from './client'
import { useDialog } from './dialog'
import './accounts.css'
import './pools.css'

type Accounts = LaunchAgent['accounts']
export type ManagePool = (command: PoolCommand) => Promise<Response>

const until = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })

export function poolSummary(pool: RemotePool, accounts: Accounts) {
  if (pool.partial) return 'Some accounts are unavailable. Review this pool on the PC.'
  return pool.members.map(m => accounts.find(a => a.id === m.account)?.name ?? 'Account').join(' → ') || 'No accounts'
}

type Props = {
  trigger: HTMLButtonElement
  pool?: RemotePool
  /** The latest catalog. Absent while the phone reconnects. */
  options?: LaunchAgent
  manage: ManagePool
  close: () => void
}

/** One pool. It outlives panes and connections, so nothing typed is lost.
 * Account handles and names can change meanwhile, so the form holds the
 * PC's member keys. */
export function PoolDialog({ trigger, pool, options, manage, close }: Props) {
  const dialog = useDialog(trigger, 'h2', '.session-toggle')
  const latest = options?.pools?.pools.find(row => row.id === pool?.id)
  const names = useRef(new Map<PoolMember, string>())
  // Without keys the PC has no pools to offer now: locked, or not readable.
  const keys = Object.values(options?.pools?.keys ?? {})
  // After Remote restarts on the PC no key is known. Never match by name.
  const restarted = !!keys.length && !!names.current.size && !keys.some(key => names.current.has(key))
  const usable = !!keys.length && !restarted
  const seen = useRef<LaunchAgent>(undefined)
  if (usable) seen.current = options
  const accounts = (seen.current?.accounts ?? []).filter(a => !seen.current?.pools?.aliases?.includes(a.id))
  const keyOf = (id: string) => seen.current?.pools?.keys?.[id] ?? id
  const accountOf = (key: PoolMember) => accounts.find(a => keyOf(a.id) === key)
  // A removed account keeps the name it was last shown with.
  for (const a of accounts) names.current.set(keyOf(a.id), a.name)
  const nameOf = (key: PoolMember) => names.current.get(key) ?? 'Unavailable account'
  const [risk] = useState(!pool && !!options?.pools?.risk)
  const [name, rename] = useState(pool?.name ?? '')
  const [members, order] = useState<PoolMember[]>(() => pool?.members.map(m => keyOf(m.account)) ?? [])
  const [threshold, limit] = useState(String(pool?.threshold ?? POOL_THRESHOLD_DEFAULT))
  const [weeklyThreshold, limitWeek] = useState(String(pool?.weeklyThreshold ?? POOL_WEEKLY_THRESHOLD_DEFAULT))
  const separate = seen.current?.pools?.separateThresholds
  const [whenExhausted, exhausted] = useState(pool?.whenExhausted ?? 'resume')
  const [accepted, accept] = useState(false)
  const [deleting, askDelete] = useState(false)
  const [busy, lock] = useState(false)
  const [error, fail] = useState('')
  const profiles = accounts.map(a => ({ id: keyOf(a.id), agentId: 'claude-code' }))
  const draft = { name, members, threshold: Number(threshold), weeklyThreshold: Number(weeklyThreshold), whenExhausted }

  async function run(command: PoolCommand, finish = close) {
    if (busy) return
    lock(true)
    fail('')
    const result = await manage(command)
    lock(false)
    if (!result.error) finish()
    else fail(result.error === unknownDelivery
      ? 'The PC did not confirm this. Check the list of pools before you try again.' : result.error)
  }
  function save() {
    if (busy || deleting) return
    const gone = members.find(m => !accountOf(m))
    const problem = gone !== undefined ? nameOf(gone) + ' is no longer available. Remove it from the pool.' : validateDraft(draft, profiles) ?? (risk && !accepted ? 'Confirm the terms risk first.' : null)
    if (problem) return fail(problem)
    void run({
      op: 'pool.save', ...target, name: name.trim(), threshold: draft.threshold, whenExhausted,
      ...(separate && { weeklyThreshold: draft.weeklyThreshold }),
      members: members.flatMap(m => accountOf(m)?.id ?? []), ...(risk && { confirmed: true as const }),
    })
  }
  const locked = busy || !usable
  const notice = !options ? 'Reconnecting. Your changes are kept here.'
    : restarted ? 'Remote was restarted on the PC. Close this and open it again.'
      : options.pools?.locked ? 'Your organisation turned account pools off.'
        : !usable && 'Account pools are not available on the PC right now.'
  const free = accounts.filter(a => !members.includes(keyOf(a.id)))
  const target = pool && { pool: pool.id, poolRevision: pool.revision }
  return (
    <dialog ref={dialog} className="remote-dialog account-picker" aria-labelledby="pool-title" onClose={close}
      onCancel={event => { if (busy) event.preventDefault() }}>
      <div className="account-heading">
        <h2 tabIndex={-1} id="pool-title">{pool ? 'Edit account pool' : 'New account pool'}</h2>
        <button aria-label="Close pool" onClick={close}><X size={20} /></button>
      </div>
      <form className="pool-editor" onChange={() => fail('')} onSubmit={e => { e.preventDefault(); save() }}>
        <div className="pool-fields" onFocus={event => {
          // WebKit can leave the focused field partly outside this short
          // scrollport after a keyboard resize or a validation error.
          event.target.scrollIntoView({ block: 'nearest' })
        }}>
          {notice && <p role="status">{notice}</p>}
          {pool?.partial && <p>The phone cannot show every account of this pool. Edit it on the PC.</p>}
          <label>Name
            <input value={name} maxLength={MAX_ALIAS_LENGTH} autoComplete="off" disabled={busy}
              onChange={e => rename(e.target.value)} />
          </label>
          <div role="group" aria-label="Accounts in rotation order">
            <span>Accounts, in rotation order</span>
            <ol>
              {members.map((member, i) => {
                const label = nameOf(member)
                const account = accountOf(member)?.id
                const now = latest?.members.find(m => m.account === account)
                return (
                  <li key={member}>
                    <span><bdi>{label}</bdi>
                      {!account && <small>No longer available</small>}
                      {now?.state === 'unavailable' && <small>Used up{now.until
                        ? ' until ' + until.format(now.until) : ' or signed out'}</small>}
                    </span>
                    {now?.blocked && target && account && (
                      <button type="button" disabled={locked} aria-label={'Clear limit of ' + label}
                        onClick={() => void run({ op: 'pool.unblock', ...target, account }, () => {})}>Clear limit</button>
                    )}
                    <button type="button" disabled={busy || !i} aria-label={'Move ' + label + ' up'}
                      onClick={() => order(moveMember(members, i, -1))}><ArrowUp size={17} /></button>
                    <button type="button" disabled={busy || i === members.length - 1} aria-label={'Move ' + label + ' down'}
                      onClick={() => order(moveMember(members, i, 1))}><ArrowDown size={17} /></button>
                    <button type="button" disabled={busy} aria-label={'Remove ' + label}
                      onClick={() => order(removeMember(members, i))}><X size={17} /></button>
                  </li>
                )
              })}
            </ol>
            {free.length > 0 && (
              <select aria-label="Add account" value="" disabled={busy} onChange={e => order(addMember(members, e.target.value))}>
                <option value="" disabled>Add account…</option>
                {free.map(a => <option key={a.id} value={keyOf(a.id)}>{a.name}</option>)}
              </select>
            )}
          </div>
          <label>{separate ? '5-hour threshold' : 'Move on at percent used'} ({POOL_THRESHOLD_MIN}–{POOL_THRESHOLD_MAX}%)
            <input inputMode="numeric" value={threshold} disabled={busy} maxLength={2}
              onChange={e => limit(e.target.value)} />
          </label>
          {separate && <label>Weekly threshold ({POOL_THRESHOLD_MIN}–{POOL_THRESHOLD_MAX}%)
            <input inputMode="numeric" value={weeklyThreshold} disabled={busy} maxLength={2}
              onChange={e => limitWeek(e.target.value)} />
          </label>}
          <label>When every account is used up
            <select value={whenExhausted} disabled={busy}
              onChange={e => exhausted(e.target.value === 'notify' ? 'notify' : 'resume')}>
              <option value="resume">Wait for the reset and continue</option>
              <option value="notify">Notify me only</option>
            </select>
          </label>
          {risk && (
            <label className="pool-risk">
              <input type="checkbox" checked={accepted} disabled={busy} onChange={e => accept(e.target.checked)} />
              <span><strong>I understand.</strong> {POOL_RISK_TEXT}</span>
            </label>
          )}
        </div>
        <div className="pool-actions">
          {error && <p role="alert">{error}</p>}
          {deleting && target && <p>Delete “{pool?.name}”? Its panes stay on their current account.</p>}
          {/* Keep this button and its focus through both steps. If React
              reuses Keep as Save, its click can submit the form. */}
          {target && <button type="button" disabled={busy} onClick={event => {
            event.preventDefault()
            fail('')
            askDelete(!deleting)
          }}>
            {deleting ? 'Keep' : 'Delete'}
          </button>}
          {deleting && target ? (
            <button key="delete" type="button" className="danger" disabled={locked}
              onClick={() => void run({ op: 'pool.delete', ...target })}>Delete pool</button>
          ) : (
            <button key="save" type="submit" className="primary" disabled={locked || pool?.partial}>{busy ? 'Saving…' : 'Save pool'}</button>
          )}
        </div>
      </form>
    </dialog>
  )
}
