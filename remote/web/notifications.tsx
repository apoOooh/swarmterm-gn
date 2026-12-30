import { useContext, useEffect, useRef, useState } from 'react'
import { showNames, showsNames, showAccountNames, showsAccountNames } from './notification-labels'
import { listDevices, type Device } from './client'
import { CapacityError, enabledKinds, pushKey, pushSupport, sendTest, turnOff, turnOn } from './push'
import { all, kinds, type Kind } from './push-subscription'
import { NotificationGroups } from './notification-groups'
import { inactiveFilter, recommended, rememberFilter, type Policies } from './notification-policy'
import { SettingsPC } from './settings'
import './notifications.css'

const advice = {
  blocked: 'Blocked in this browser. Allow notifications for this site in the browser or phone settings, then return here.',
  install: 'On iPhone and iPad, notifications need iOS 16.4 or later and a Home Screen page. ' +
    'In Safari choose Share → Add to Home Screen, open SwarmTerm from there and sign in.',
  unsupported: 'This browser does not support notifications.',
}
const problems: Record<string, string> = {
  'signed-out': 'Sign in to manage notifications.',
  'old-gateway': 'The Remote gateway does not support notifications yet.',
}
const lastPc = () => {
  try {
    return localStorage.getItem('pc')
  } catch {
    return null
  }
}

export function Notifications() {
  const connected = useContext(SettingsPC)
  const [support, setSupport] = useState(pushSupport)
  const [gateway, setGateway] = useState<{ key: string; advanced: boolean }>()
  const [devices, setDevices] = useState<Device[]>([])
  const [chosen, choose] = useState(connected?.pc ?? '')
  const [policies, setPolicies] = useState<Policies>()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [details, setDetails] = useState(false)
  const [names, setNames] = useState(false)
  const turn = useRef(0)
  const acting = useRef(false)
  const [pc, setPc] = useState<string>()
  const on = all.filter(kind => policies?.[kind])
  const accounts = pc && gateway?.advanced && connected?.pc === pc ? connected.alertAccounts : undefined

  async function load() {
    const mine = ++turn.current
    const current = pushSupport()
    setSupport(current)
    if (current !== 'ready') return
    try {
      const [found, { devices: rows }] = await Promise.all([pushKey(), listDevices()])
      if (mine !== turn.current) return
      if (typeof found === 'string') {
        setPolicies(undefined)
        return setNotice(problems[found])
      }
      if (!rows) throw Error()
      setGateway(found)
      setDevices(rows)
      const target = rows.find(d => d.id === chosen) ?? rows.find(d => d.id === lastPc()) ?? rows[0]
      if (!target) {
        setPolicies(undefined)
        return setNotice('Register a PC first.')
      }
      if (chosen && chosen !== target.id) {
        setPolicies(undefined)
        choose(target.id)
        return
      }
      const enabled = await enabledKinds(target.id, found.advanced)
      const [chat, account] = await Promise.all([
        enabled.waiting ? showsNames(target.id).catch(() => false) : false,
        enabled.account ? showsAccountNames(target.id).catch(() => false) : false,
      ])
      if (mine !== turn.current) return
      setPc(target.id)
      setDetails(chat)
      setNames(account)
      setPolicies(enabled)
      setNotice('')
      return true
    } catch {
      if (mine === turn.current) {
        setPolicies(undefined)
        setNotice('Could not check notifications. Close and reopen Settings.')
      }
    }
  }
  useEffect(() => {
    setPolicies(undefined)
    setNotice('')
    void load()
    const returned = () => { if (!document.hidden && !acting.current) void load() }
    document.addEventListener('visibilitychange', returned)
    return () => {
      turn.current++
      document.removeEventListener('visibilitychange', returned)
    }
  }, [chosen])

  async function act(run: () => Promise<string>, failed: string) {
    if (acting.current) return
    acting.current = true
    turn.current++
    setBusy(true)
    setNotice('')
    let text = failed
    try {
      text = await run()
    } catch (error) {
      if (error instanceof CapacityError) text = 'PC subscription limit reached. Disable notifications on another device first.'
    }
    if (await load()) setNotice(text)
    acting.current = false
    setBusy(false)
  }
  const change = (patch: Policies) => void act(async () => {
    let unavailable = false
    for (const kind of all) {
      const policy = patch[kind]
      if (!policy) continue
      if (!policy.events.length) {
        if (kind === 'account' && policies?.account) {
          try { rememberFilter(pc!, policies.account) } catch { unavailable = true }
        }
        await turnOff(kind, pc)
      } else {
        const rule = kind === 'admin' || (kind === 'waiting' && !accounts) ? undefined :
          kind === 'account' ? { ...inactiveFilter(pc!), ...policies?.account, ...policy } : policy
        if (!await turnOn(kind, pc!, gateway!.key, rule)) return 'Permission not given.'
      }
    }
    return unavailable ? 'Muted. Storage unavailable. Recheck account exclusions and levels before enabling.' : 'Saved'
  }, 'Could not change notifications. Check the current choices and try again.')
  const test = () => void act(async () => {
    const status = await sendTest(on[0], pc!)
    if (status === 200) return 'Test sent. It looks the same as a real notification.'
    if (status === 429) return 'Wait a minute before the next test.'
    if (status === 401) return problems['signed-out']
    if (status === 502) return 'The push service did not accept the test. Turn notifications off and on again.'
    throw Error()
  }, 'Could not send the test. Try again.')
  const simple = (kind: Kind) => (
    <label key={kind}>
      {kinds[kind]}
      <input type="checkbox" checked={!!policies?.[kind]} disabled={busy}
        onChange={() => change({ [kind]: policies?.[kind] ? { events: [] } : recommended[kind] })} />
    </label>
  )
  return (
    <div className="rs-card rs-push">
      <h3>Notifications</h3>
      {support !== 'ready' ? <p role="status">{advice[support]}</p> : <>
        {devices.length > 1 ? (
          <label>
            PC
            <select value={pc} disabled={busy} onChange={e => { setPolicies(undefined); choose(e.target.value) }}>
              {devices.map(d => <option key={d.id} value={d.id}>{'PC · ' + d.id.slice(0, 8)}</option>)}
            </select>
          </label>
        ) : pc && <p>PC · {pc.slice(0, 8)}</p>}
        <div role="status">
          {policies && <span>{on.length ? 'On' : 'Off'}</span>}
          <span>{busy ? 'Saving…' : notice || (!policies ? 'Checking…' : '')}</span>
        </div>
        {policies && pc && <>
          <p>For this browser and PC only. {Notification.permission === 'granted'
            ? 'Browser permission granted.' : 'Allow notifications when you turn on the first alert.'}</p>
          {!accounts && <>
            <p>{!gateway?.advanced ? 'Update the gateway' : connected?.pc === pc ? 'Update the desktop app' :
              'Connect to this PC'} for individual request types and account alerts.</p>
            {simple('waiting')}
            {policies.account && simple('account')}
          </>}
          {accounts && <p>The gateway filters alerts using event types, usage percentages and
            opaque account IDs. Account names stay on your paired devices.</p>}
          {simple('admin')}
          {accounts && <NotificationGroups key={pc} pc={pc} accounts={accounts} policies={policies}
            busy={busy} change={change} />}
          {(policies.waiting || policies.account) && <h4>Lock screen privacy</h4>}
          {policies.waiting && <label>
            Save workspace and chat names on this device and show them on the lock screen when available
            <input type="checkbox" checked={details} disabled={busy} onChange={() => void act(async () => {
              await showNames(pc, !details)
              return 'Saved'
            }, 'Could not change notification details.')} />
          </label>}
          {policies.account && <label>
            Save account names on this device and show them for account alerts on the lock screen
            <input type="checkbox" checked={names} disabled={busy} onChange={() => void act(async () => {
              await showAccountNames(pc, !names)
              return 'Saved'
            }, 'Could not change account name privacy.')} />
          </label>}
          {!!on.length && <button disabled={busy} onClick={test}>Send test</button>}
        </>}
      </>}
    </div>
  )
}
