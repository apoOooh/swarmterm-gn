import { useEffect, useRef, useState } from 'react'
import { showNames, showsNames } from './notification-labels'
import { listDevices, type Device } from './client'
import { enabledKinds, kinds, pushKey, pushSupport, sendTest, turnOff, turnOn, type Kind } from './push'

const names = Object.keys(kinds) as Kind[]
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
  const [support, setSupport] = useState(pushSupport)
  const [key, setKey] = useState('')
  const [devices, setDevices] = useState<Device[]>([])
  const [chosen, choose] = useState('')
  const [on, setOn] = useState<Kind[]>()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const turn = useRef(0)
  const pc = chosen || (devices.find(d => d.id === lastPc()) ?? devices[0])?.id

  const [details, setDetails] = useState(false)
  useEffect(() => {
    let active = true
    setDetails(false)
    if (pc && on?.includes('waiting')) void showsNames(pc).then(value => {
      if (active) setDetails(value)
    }).catch(() => {})
    return () => { active = false }
  }, [pc, on])

  async function load() {
    const current = pushSupport()
    setSupport(current)
    if (current !== 'ready') return
    const mine = ++turn.current
    try {
      const [found, { devices: rows }] = await Promise.all([pushKey(), listDevices()])
      if (mine !== turn.current) return
      if (problems[found]) return setNotice(problems[found])
      if (!rows) throw Error()
      setKey(found)
      setDevices(rows)
      const target = rows.find(d => d.id === chosen) ?? rows.find(d => d.id === lastPc()) ?? rows[0]
      if (!target) return setNotice('Register a PC first.')
      const enabled = await enabledKinds(target.id)
      if (mine !== turn.current) return
      setOn(enabled)
      setNotice('')
    } catch {
      if (mine === turn.current) setNotice('Could not check notifications. Close and reopen Settings.')
    }
  }
  useEffect(() => {
    setOn(undefined)
    void load()
    // Permission can change in the phone's settings meanwhile.
    const returned = () => { if (!document.hidden) void load() }
    document.addEventListener('visibilitychange', returned)
    return () => {
      turn.current++
      document.removeEventListener('visibilitychange', returned)
    }
  }, [chosen])

  async function act(run: () => Promise<string>, failed: string) {
    turn.current++
    setBusy(true)
    let text = failed
    try {
      text = await run()
    } catch {
      // Show the state the gateway really has.
    }
    await load()
    setNotice(old => text || old)
    setBusy(false)
  }
  const toggle = (kind: Kind) => void act(async () => {
    if (on!.includes(kind)) await turnOff(kind, pc)
    else if (!await turnOn(kind, pc!, key)) return Notification.permission === 'denied' ? '' : 'Permission not given.'
    return ''
  }, 'Could not change notifications. Try again.')
  const test = () => void act(async () => {
    const status = await sendTest(on![0], pc!)
    if (status === 200) return 'Test sent. It looks the same as a real notification.'
    if (status === 429) return 'Wait a minute before the next test.'
    if (status === 401) return problems['signed-out']
    if (status === 502) return 'The push service did not accept the test. Turn notifications off and on again.'
    throw Error()
  }, 'Could not send the test. Try again.')

  return (
    <div className="rs-card rs-push">
      <h3>Notifications</h3>
      {support !== 'ready' ? <p role="status">{advice[support]}</p> : <>
        <p>
          Tap “Agent needs input” to open the chat for a question or other request, even when the app is closed.
          Requires an updated PC.
        </p>
        {devices.length > 1 && (
          <label>
            PC
            <select value={pc} disabled={busy} onChange={e => choose(e.target.value)}>
              {devices.map(d => <option key={d.id} value={d.id}>{'PC · ' + d.id.slice(0, 8)}</option>)}
            </select>
          </label>
        )}
        {on && names.map(kind => (
          <label key={kind}>
            {kinds[kind]}
            <input type="checkbox" checked={on.includes(kind)} disabled={busy} onChange={() => toggle(kind)} />
          </label>
        ))}
        {pc && on?.includes('waiting') && <label>
          Save workspace and chat names on this device and show them on the lock screen when available
          <input type="checkbox" checked={details} disabled={busy} onChange={() => void act(async () => {
            await showNames(pc, !details)
            return ''
          }, 'Could not change notification details.')} />
        </label>}
        <div role="status">{notice || (!on ? 'Checking…' : busy ? 'Updating…' : on.length ? 'On' : 'Off')}</div>
        {!!on?.length && <button disabled={busy} onClick={test}>Send test</button>}
      </>}
    </div>
  )
}
