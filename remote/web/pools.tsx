import { useRef, useState } from 'react'
import { ArrowDown, ArrowUp, X } from 'lucide-react'
import {
  POOL_NAME_MAX, POOL_THRESHOLD_DEFAULT, POOL_THRESHOLD_MAX, POOL_THRESHOLD_MIN,
} from '../../src/lib/account-pool-edit'
import type { LaunchAgent, PoolCommand, RemotePool, Response } from '../../src/remote/protocol'

type Accounts = LaunchAgent['accounts']
export type ManagePool = (command: PoolCommand) => Promise<Response>

const until = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })

export function poolSummary(pool: RemotePool, accounts: Accounts) {
  return pool.members.map(m => accounts.find(a => a.id === m.account)?.name ?? 'Account').join(' → ') || 'No accounts'
}

/** Keep in step with the desktop's Settings → Accounts → Pools. */
const RISK = 'Anthropic’s usage policy may treat using several accounts to get around usage limits as a violation ' +
  'and suspend the accounts involved. The risk is yours.'

type Props = {
  pool?: RemotePool
  accounts: Accounts
  risk: boolean
  manage: ManagePool
  close: () => void
}

/** One pool. Mounted per edit, so a poll never overwrites what was typed. */
export function PoolEditor({ pool: shown, accounts, risk, manage, close }: Props) {
  // Saving names the exact version that this form started from.
  const [pool] = useState(shown)
  const [name, rename] = useState(pool?.name ?? '')
  const [members, order] = useState(() => pool?.members.map(m => m.account) ?? [])
  const [threshold, limit] = useState(String(pool?.threshold ?? POOL_THRESHOLD_DEFAULT))
  const [whenExhausted, exhausted] = useState(pool?.whenExhausted ?? 'resume')
  const [accepted, accept] = useState(false)
  const [deleting, askDelete] = useState(false)
  const [busy, lock] = useState(false)
  const [error, fail] = useState('')
  const running = useRef(false)
  const label = (id: string) => accounts.find(a => a.id === id)?.name ?? 'Unavailable account'
  const percent = Number(threshold)
  const problem = !name.trim() ? 'Give the pool a name.' : !members.length ? 'Add at least one account.'
    : !Number.isInteger(percent) || percent < POOL_THRESHOLD_MIN || percent > POOL_THRESHOLD_MAX
      ? 'Use a whole number from ' + POOL_THRESHOLD_MIN + ' to ' + POOL_THRESHOLD_MAX + ' percent.'
      : risk && !accepted ? 'Confirm the terms risk first.' : ''

  async function run(command: PoolCommand, finish?: () => void) {
    if (running.current) return
    running.current = true
    lock(true)
    fail('')
    const result = await manage(command)
    running.current = false
    lock(false)
    if (result.error) fail(result.error + ' If the pool changed on the PC, go back and open it again.')
    else (finish ?? close)()
  }
  function move(index: number, by: number) {
    const next = [...members]
    ;[next[index], next[index + by]] = [next[index + by], next[index]]
    order(next)
  }
  const free = accounts.filter(a => !members.includes(a.id))
  const target = pool && { pool: pool.id, poolRevision: pool.revision }
  return (
    <form className="pool-editor" onChange={() => fail('')} onSubmit={e => {
      e.preventDefault()
      if (problem) fail(problem)
      else void run({
        op: 'pool.save', ...target, name: name.trim(), members, threshold: percent, whenExhausted,
        ...(risk && { confirmed: true as const }),
      })
    }}>
      <label>Name
        <input value={name} maxLength={POOL_NAME_MAX} autoComplete="off" disabled={busy}
          onChange={e => rename(e.target.value)} />
      </label>
      <div role="group" aria-label="Accounts in rotation order">
        <span>Accounts, in rotation order</span>
        <ol>
          {members.map((id, i) => {
            const member = shown?.members.find(m => m.account === id)
            return (
              <li key={id}>
                <span><bdi>{label(id)}</bdi>
                  {member?.state === 'unavailable' && <small>Used up{member.until
                    ? ' until ' + until.format(member.until) : ' or signed out'}</small>}
                </span>
                {member?.blocked && target && (
                  <button type="button" disabled={busy} aria-label={'Clear limit of ' + label(id)}
                    onClick={() => void run({ op: 'pool.unblock', ...target, account: id }, () => {})}>Clear limit</button>
                )}
                <button type="button" disabled={busy || !i} aria-label={'Move ' + label(id) + ' up'}
                  onClick={() => move(i, -1)}><ArrowUp size={17} /></button>
                <button type="button" disabled={busy || i === members.length - 1} aria-label={'Move ' + label(id) + ' down'}
                  onClick={() => move(i, 1)}><ArrowDown size={17} /></button>
                <button type="button" disabled={busy} aria-label={'Remove ' + label(id)}
                  onClick={() => order(members.filter(m => m !== id))}><X size={17} /></button>
              </li>
            )
          })}
        </ol>
        {free.length > 0 && (
          <select aria-label="Add account" value="" disabled={busy} onChange={e => order([...members, e.target.value])}>
            <option value="" disabled>Add account…</option>
            {free.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        )}
      </div>
      <label>Move on at percent used
        <input inputMode="numeric" value={threshold} disabled={busy} maxLength={2}
          onChange={e => limit(e.target.value)} />
      </label>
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
          <span>{RISK} I understand.</span>
        </label>
      )}
      {error && <p role="alert">{error}</p>}
      {deleting && target ? (
        <div className="pool-actions">
          <p>Delete this pool? Its panes stay on their current account.</p>
          <button type="button" disabled={busy} onClick={() => askDelete(false)}>Keep</button>
          <button type="button" className="danger" disabled={busy}
            onClick={() => void run({ op: 'pool.delete', ...target })}>Delete pool</button>
        </div>
      ) : (
        <div className="pool-actions">
          {target && <button type="button" disabled={busy} onClick={() => askDelete(true)}>Delete</button>}
          <button type="submit" className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save pool'}</button>
        </div>
      )}
    </form>
  )
}
