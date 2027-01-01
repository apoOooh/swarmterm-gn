import { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, Clock3, Pencil, Plus, Repeat, UserRound, X } from 'lucide-react'
import { usageAge } from '../../src/lib/account-usage'
import { recoveryLabel } from '../../src/lib/recovery-label'
import { poolReasonText } from '../../src/lib/pool-reason'
import {
  switchProblems, switchReasons, type LaunchAgent, type Pane, type PaneAccountState, type PoolRotate, type RemotePool,
  type RemoteUsage, type RemoteWindow,
} from '../../src/remote/protocol'
import { agentName } from './agent'
import { useDialog } from './dialog'
import { poolSummary } from './pools'
import './accounts.css'
import './pools.css'

const reset = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })

function percent(window?: RemoteWindow) {
  return window ? Math.round(window.pct) + '%' : '—'
}

function thresholds(pool: RemotePool) {
  return pool.weeklyThreshold === undefined ? pool.threshold + '%'
    : pool.threshold + '% of 5h or ' + pool.weeklyThreshold + '% of weekly usage'
}

export function headerUsage(usage?: RemoteUsage) {
  const parts: string[] = []
  if (usage?.fiveHour) parts.push('5H ' + percent(usage.fiveHour))
  if (usage?.sevenDay) parts.push('7D ' + percent(usage.sevenDay))
  return parts.join(' · ') || 'Usage —'
}

function WindowLine({ label, value }: { label: string; value?: RemoteWindow }) {
  return (
    <span className="account-window">
      <b>{label}</b>
      <span>{percent(value)}{value && ' used'}</span>
      <span>{value?.resetsAt ? 'Resets ' + reset.format(value.resetsAt * 1000)
        : value ? 'Reset unknown' : 'Unavailable'}</span>
    </span>
  )
}

export function Usage({ usage }: { usage?: RemoteUsage }) {
  const age = usage && usageAge(usage.at, Date.now())
  return (
    <span className="account-usage">
      <WindowLine label="5h" value={usage?.fiveHour} />
      <WindowLine label="7d" value={usage?.sevenDay} />
      {usage && <span className="account-age">Updated {age ?? 'within 5 min'}</span>}
    </span>
  )
}

type PaneChange =
  | { op: 'account.switch' | 'account.cancel' | 'account.force'; account: string }
  | { op: 'pool.join'; pool: string; poolRevision: string }
  | { op: 'pool.leave' }
  | { op: 'pool.rotate'; rotate: PoolRotate; account?: string }

type Props = {
  pane: Pane
  options?: LaunchAgent
  busy: boolean
  refresh: () => void
  /** `name`: the account or pool transition shown on the confirmation. */
  change: (change: PaneChange, trigger: HTMLButtonElement, name: string) => void
  /** Open the editor. It outlives this pane and its connection. */
  edit: (trigger: HTMLButtonElement, pool?: RemotePool) => void
}

export function PaneAccounts({ pane, options, busy, refresh, change, edit }: Props) {
  const [, tick] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => tick(n => n + 1), 60000)
    return () => clearInterval(timer)
  }, [])
  const [trigger, show] = useState<HTMLButtonElement>()
  const view = pane.account
  const current = options?.accounts.find(row => row.id === view?.current)
  const codex = options?.agent === 'codex' && !!current
  useEffect(() => {
    if (codex) refresh()
  }, [codex, refresh])
  if (!view || !current || !options) return null
  const usage = current.usage
  const age = usage && usageAge(usage.at, Date.now())
  const pool = options.pools?.pools.find(row => row.id === view.pool)
  const status = view.pending ? (view.pending.hold ? 'Queued · ' + switchReasons[view.pending.hold] : 'Queued')
    : view.failed ? 'Failed' : view.recovery ? recoveryLabel[view.recovery] : view.rotation?.status
  return (
    <>
      {/* Keep the confirmation's return target focusable even when the
          PC takes a while to apply a switch. Block activation until then. */}
      <button className="pane-account" aria-haspopup="dialog" title="Change account or pool" aria-disabled={busy}
        onClick={e => {
          if (busy) return
          show(e.currentTarget)
          if (codex) refresh()
        }}>
        {view.pooled ? <Repeat size={16} aria-label="Account pool" /> : <UserRound size={16} aria-hidden="true" />}
        <b>Account</b>
        <bdi>{pool && <span className="account-prefix">{pool.name} › </span>}{current.name}</bdi>
        {status ? <span className="pane-account-status">{status}</span> : age && <Clock3 size={15} data-age aria-label={age} />}
        {view.rotation?.reason && <span className="pool-reason">{poolReasonText(view.rotation.reason)}</span>}
        {usage?.fiveHour && <WindowLine label="5h " value={usage.fiveHour} />}
        {usage?.sevenDay && <WindowLine label="7d " value={usage.sevenDay} />}
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      {trigger && <AccountPicker trigger={trigger} close={() => show(undefined)} options={options}
        view={view} busy={busy} edit={pool => { show(undefined); edit(trigger, pool) }} change={(command, name) => {
          const label = command.op === 'pool.leave' ? name + ' · Keep ' + current.name
            : command.op === 'account.cancel' ? 'Keep ' + current.name + ' · Cancel switch to ' + name
            : current.name + ' → ' + name
          change(command, trigger, label)
          show(undefined)
        }} />}
    </>
  )
}

function AccountPicker({ trigger, close, options, view, busy, change, edit }: {
  trigger: HTMLButtonElement
  close: () => void
  options: LaunchAgent
  view: PaneAccountState
  busy: boolean
  change: (change: PaneChange, name: string) => void
  edit: (pool?: RemotePool) => void
}) {
  const dialog = useDialog(trigger, 'h2')
  const { accounts, pools: catalog } = options
  const hold = view.pending?.hold
  const pending = accounts.find(row => row.id === view.pending?.target)
  const pools = catalog?.pools ?? []
  const pool = pools.find(row => row.id === view.pool)
  const current = accounts.find(row => row.id === view.current)!
  const { rotation } = view
  const problem = view.problem && Object.hasOwn(switchProblems, view.problem) ? switchProblems[view.problem] : undefined
  const next = accounts.find(row => row.id === rotation?.next)
  const rotate = (kind: PoolRotate, account?: string) =>
    change({ op: 'pool.rotate', rotate: kind, account }, next?.name ?? 'Pool')
  return (
    <dialog ref={dialog} className="remote-dialog account-picker" aria-labelledby="accounts-title"
      onCancel={close} onClose={close} onClick={e => { if (e.target === e.currentTarget) close() }}>
      <div className="account-heading">
        <h2 tabIndex={-1} id="accounts-title">{agentName(options.agent)} accounts</h2>
        <button aria-label="Close accounts" onClick={close}><X size={20} /></button>
      </div>
      <div className="account-list">
        {view.pending && <div className="account-pending">
          Queued · {pending?.name ?? 'Check PC'}{hold && ' · ' + switchReasons[hold]}
          {pending && view.canSwitch && view.pending.canForce && <button disabled={busy}
            onClick={() => change({ op: 'account.force', account: pending.id }, pending.name)}>Switch now</button>}
          {pending && view.canSwitch && <button disabled={busy}
            onClick={() => change({ op: 'account.cancel', account: pending.id }, pending.name)}>Cancel switch</button>}
        </div>}
        {view.failed && <p role="status">Switch failed. {problem ?? 'Check your PC.'}</p>}
        {view.recovery && <p role="status">{recoveryLabel[view.recovery]}</p>}
        {!view.canSwitch && !(view.failed && problem) && <p role="status">{problem ?? 'Switching requires a live conversation. Send a message in this chat first.'}</p>}
        {view.pooled && catalog && (
          <section className="pool-state" aria-label="Rotation">
            <h3>Using {current.name} in {pool?.name ?? 'an account pool'}</h3>
            {rotation?.status && <p><b>{rotation.status}</b>{rotation.detail && ' · ' + rotation.detail}</p>}
            {rotation?.reason && <p>{poolReasonText(rotation.reason)}</p>}
            {rotation && !next && rotation.noNext && <p>Next: {rotation.noNext}</p>}
            <div className="pool-buttons">
              {next && rotation?.canSwitch && <button disabled={busy}
                onClick={() => rotate('switch', next.id)}>Switch to {next.name} when idle</button>}
              {next && rotation?.canSkip && <button disabled={busy}
                onClick={() => rotate('skip', next.id)}>Skip {next.name}</button>}
              {rotation && <button disabled={busy} onClick={() => rotate(rotation.paused ? 'resume' : 'pause')}>
                {rotation.paused ? 'Resume rotation' : 'Pause rotation'}</button>}
              {rotation?.waiting && <button disabled={busy} onClick={() => rotate('cancel-wait')}>Cancel wait</button>}
              <button disabled={busy} onClick={() => change({ op: 'pool.leave' }, pool?.name ?? 'Pool')}>Leave pool</button>
            </div>
          </section>
        )}
        {catalog && <>
          <h3>Account pools</h3>
          {catalog.locked ? <p>Your organisation turned account pools off.</p>
            : !pools.length && <p>A pool moves a chat to your next account when a usage limit is near.</p>}
          {pools.map(row => (
            <div className="pool-row" key={row.id}>
              <button className="account-row" aria-current={row === pool} disabled={busy || row === pool || row.partial}
                onClick={() => change({ op: 'pool.join', pool: row.id, poolRevision: row.revision }, row.name + ' at ' + thresholds(row))}>
                <span><bdi>{row.name}</bdi>{row === pool ? <small>Active pool</small> : <ChevronRight size={17} />}</span>
                <span className="pool-members">{poolSummary(row, accounts)} · moves on at {thresholds(row)}</span>
              </button>
              <button aria-label={'Edit ' + row.name} onClick={() => edit(row)}><Pencil size={17} /></button>
            </div>
          ))}
          {!catalog.locked && <button onClick={() => edit()}><Plus size={17} aria-hidden="true" />New pool</button>}
          <h3>Fixed accounts ({accounts.length})</h3>
        </>}
        {accounts.map(choice => {
          const label = choice.id === view.current ? 'Current' : pending === choice ? 'Queued' : undefined
          return (
            <button key={choice.id} disabled={busy || !!label || !view.canSwitch}
              className="account-row" aria-current={choice.id === view.current}
              onClick={() => change({ op: 'account.switch', account: choice.id }, choice.name)}>
              <span><bdi>{choice.name}</bdi>{label ? <small>{label}</small>
                : view.canSwitch && <ChevronRight size={17} />}</span>
              <Usage usage={choice.usage} />
            </button>
          )
        })}
      </div>
    </dialog>
  )
}
