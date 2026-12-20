import { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, Clock3, UserRound, X } from 'lucide-react'
import { usageAge } from '../../src/lib/account-usage'
import {
  switchReasons, type LaunchAgent, type Pane, type PaneAccountState, type RemoteUsage, type RemoteWindow,
} from '../../src/remote/protocol'
import { agentName } from './agent'
import { useDialog } from './dialog'
import './accounts.css'

type Choice = LaunchAgent['accounts'][number]
const reset = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })

function percent(window?: RemoteWindow) {
  return window ? Math.round(window.pct) + '%' : '—'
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

type Props = {
  pane: Pane
  options?: LaunchAgent
  busy: boolean
  refresh: () => void
  choose: (choice: Choice, cancel: boolean, trigger: HTMLButtonElement) => void
}

export function PaneAccounts({ pane, options, busy, refresh, choose }: Props) {
  const [, tick] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => tick(n => n + 1), 60000)
    return () => clearInterval(timer)
  }, [])
  const [trigger, show] = useState<HTMLButtonElement>()
  const view = pane.account
  const current = options?.accounts.find(row => row.id === view?.current)
  const pending = options?.accounts.find(row => row.id === view?.pending?.target)
  const codex = options?.agent === 'codex' && !!current
  useEffect(() => {
    if (codex) refresh()
  }, [codex, refresh])
  if (!view || !current || !options) return null
  const usage = current.usage
  const age = usage && usageAge(usage.at, Date.now())
  function select(choice: Choice, cancel = false) {
    if (trigger) choose(choice, cancel, trigger)
    show(undefined)
  }
  return (
    <>
      <button className="pane-account" aria-haspopup="dialog" disabled={busy}
        onClick={e => { show(e.currentTarget); if (codex) refresh() }}>
        <UserRound size={16} aria-hidden="true" />
        <bdi>{current.name}</bdi>
        {view.pending ? <span>Queued</span> : view.failed ? <span>Failed</span>
          : age && <Clock3 size={15} aria-label={age} />}
        <span>5h {percent(usage?.fiveHour)}</span>
        <span>7d {percent(usage?.sevenDay)}</span>
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      {trigger && <AccountPicker trigger={trigger} close={() => show(undefined)} options={options}
        view={view} pending={pending} select={select} />}
    </>
  )
}

function AccountPicker({ trigger, close, options, view, pending, select }: {
  trigger: HTMLButtonElement
  close: () => void
  options: LaunchAgent
  view: PaneAccountState
  pending?: Choice
  select: (choice: Choice, cancel?: boolean) => void
}) {
  const dialog = useDialog(trigger, 'h2')
  const hold = view.pending?.hold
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
          {pending && view.canSwitch && <button onClick={() => select(pending, true)}>Cancel switch</button>}
        </div>}
        {view.failed && <p>Switch failed. Check your PC.</p>}
        {!view.canSwitch && <p>Switching requires a live conversation.</p>}
        {options.accounts.map(choice => {
          const label = choice.id === view.current ? 'Current' : pending === choice ? 'Queued' : undefined
          return (
            <button key={choice.id} disabled={!!label || !view.canSwitch}
              className="account-row" aria-current={choice.id === view.current}
              onClick={() => select(choice)}>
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
