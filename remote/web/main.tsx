import { SettingsButton, SettingsScope } from './settings'
import { trail, useTraversal } from './navigation'
import './style.css'
import { createRoot } from 'react-dom/client'
import { useEffect, useRef, useState } from 'react'
import { ArrowRight, LogOut, Monitor, MonitorSmartphone, SquareTerminal } from 'lucide-react'
import { keyProblem, listDevices, post, pairing, forget, pendingPair, storageAdvice, type Device } from './client'
import {
  beginPairing, clearInvitation, discardCredentials, invalidLink, isInvalid, isPairingLink, openInvitation,
  setupStopped, takeRegistration, type Invitation,
} from './invitation'
import { ResumeProvider } from './resume-status'
import { Session } from './session'
import { useConfirmation } from './confirmation'
import { homeScreenApp, installed } from './display'
import { InstallFirst, InstallHint } from './install-card'
import { PasteLink } from './paste-link'
import { stopNotifications } from './push'
import { UpdateNotice } from './reload'
import { fromNotification, remember, takeReturn } from './return'
import { unsaved, useUnsaved } from './unsaved'
import { valid } from '../../src/remote/channel'

// Only the installed Android app opts into painting behind the gesture
// area. Its controls still use the browser's safe-area insets.
if (installed() && /Android/i.test(navigator.userAgent)) {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]')
  if (meta) meta.content = meta.content.replace('viewport-fit=contain', 'viewport-fit=cover')
  const theme = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (theme) theme.content = getComputedStyle(document.documentElement).getPropertyValue('--panel').trim() || theme.content
}

// Some mobile browsers resize only the visual viewport for the keyboard.
const viewport = window.visualViewport
function updateViewport() {
  if (viewport && viewport.scale !== 1) return
  const height = viewport?.height ?? window.innerHeight
  if (height <= 0) return
  // Keyboard panning can move the visual viewport without resizing it.
  document.documentElement.style.setProperty('--viewport-top', Math.max(0, viewport?.offsetTop ?? 0) + 'px')
  document.documentElement.style.setProperty('--height', height + 'px')
  document.documentElement.classList.toggle('short-viewport', height <= 380)
  document.documentElement.classList.toggle('compact-viewport', height <= 480)
}
const resizeTarget = viewport ?? window
resizeTarget.addEventListener('resize', updateViewport)
viewport?.addEventListener('scroll', updateViewport)
window.addEventListener('pageshow', updateViewport)
document.addEventListener('visibilitychange', updateViewport)
updateViewport()

const logoutKey = 'remote.logout'
const signIn = () => location.assign('/auth/login')
const reload = () => location.reload()

function Home({ invitation, problem, stayHome }: { stayHome?: boolean; invitation?: Invitation; problem?: string }) {
  const [devices, set] = useState<Device[]>([])
  const [error, warn] = useState(problem ?? '')
  const [pc, select] = useState('')
  const [invite, setInvite] = useState(invitation)
  const [loaded, show] = useState(false)
  // The last step ended without a usable key, so the next one is a new link.
  const [unpaired, needLink] = useState(!!problem)
  const [posting, lock] = useState<'register' | 'logout' | 'access'>()
  const confirmation = useConfirmation<Device[]>()
  const scanned = useConfirmation<never>()
  const checked = useRef(false)
  const [expired, setExpired] = useState(false)
  const auto = useRef(!problem && !stayHome)
  const revision = useRef(0)
  const destination = useRef(trail.current.pc ? trail.current : undefined)
  const [incoming, receive] = useState<{ notice?: string; alertAccount?: string; adminWait?: string }>()

  useUnsaved(!pc && !!(invite || posting))

  useTraversal(pc ? undefined : route => {
    auto.current = false
    destination.current = undefined
    revision.current++
    if (route.pc) void connect(route.pc, true)
  }, () => !!posting || !!invite)

  function cancel(message: string, cleanup = clearInvitation) {
    destination.current = undefined
    receive(undefined)
    // Invalidate in-flight registration, key lookups and polls before removing the credentials.
    confirmation.cancel()
    scanned.cancel()
    revision.current++
    auto.current = false
    if (trail.current.pc) trail.visit({})
    select('')
    setInvite(undefined)
    lock(undefined)
    needLink(!!message)
    try {
      cleanup()
      warn(message)
    } catch {
      warn(storageAdvice)
    }
  }

  useEffect(() => {
    function signedOut(event: StorageEvent) {
      if (event.key !== logoutKey || !event.newValue) return
      revision.current++
      try {
        clearInvitation()
      } finally {
        location.replace('/signed-out.html')
      }
    }
    window.addEventListener('storage', signedOut)
    return () => window.removeEventListener('storage', signedOut)
  }, [])

  // A cold launch already goes through SSO. After suspension only a fresh
  // gateway-confirmed idle expiry may do the same, once per foregrounding.
  // Never navigate over work, even if a disconnect has since closed its UI.
  useEffect(() => {
    if ((!pc && invite) || posting || !installed()) return
    let armed = false
    let probe: AbortController | undefined
    const safe = () => checked.current && (!pc || !pendingPair(pc)) && !unsaved() && !document.querySelector('dialog[open]')
    function suspend() {
      probe?.abort()
      armed = safe()
    }
    async function wake() {
      if (!armed || document.visibilityState !== 'visible') return
      armed = false
      if (!safe()) return
      const before = revision.current
      const mine = probe = new AbortController()
      const { idleExpired, status } = await listDevices(mine.signal)
      if (mine.signal.aborted || before !== revision.current || !safe() || document.visibilityState !== 'visible') return
      if (!status) armed = true // Android may restore networking after the window.
      if (!idleExpired) return
      remember(trail.current)
      signIn()
    }
    const visibility = () => document.visibilityState === 'hidden' ? suspend() : void wake()
    const restored = (event: PageTransitionEvent) => { if (event.persisted) void wake() }
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', suspend)
    window.addEventListener('pageshow', restored)
    window.addEventListener('online', wake)
    return () => {
      probe?.abort()
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pagehide', suspend)
      window.removeEventListener('pageshow', restored)
      window.removeEventListener('online', wake)
    }
  }, [pc, invite, posting])

  async function signOut() {
    cancel('')
    lock('logout')
    try {
      // The gateway only accepts this while the session is valid.
      await stopNotifications()
      await post('logout')
      try {
        localStorage.setItem(logoutKey, String(Date.now()))
      } catch {
        // With storage blocked, other tabs still stop at the next 401.
      }
      location.replace('/signed-out.html')
    } catch {
      lock(undefined)
      warn('Logout failed')
    }
  }

  async function register() {
    if (!invite || invite.kind === 'pair' || posting) return
    const attempt = ++revision.current
    auto.current = false
    lock('register')
    try {
      const { id, secret } = takeRegistration(invite)
      const response = await post('enroll', id)
      if (attempt !== revision.current) return
      if (!secret) {
        cancel('Return to SwarmTerm to pair your phone.')
        return
      }
      const { device } = await response.json()
      if (attempt !== revision.current) return
      if (!valid(device) || device === id || devices.some((d) => d.id === device)) throw Error()
      setInvite(beginPairing(device, secret))
      auto.current = true
      warn('')
      lock(undefined)
    } catch (error) {
      if (attempt !== revision.current) return
      if (error instanceof Error && error.cause === 409) {
        cancel('You have 20 PCs. Find an unused PC in the list and choose Manage access → Revoke PC. ' +
          'Then turn remote control off and on for a new QR code.', discardCredentials)
        return
      }
      const notice = error instanceof DOMException
        ? storageAdvice : 'Enrollment expired. Turn off and enable again on the PC.'
      cancel(notice, discardCredentials)
    }
  }

  async function connect(id: string, restoring = false) {
    confirmation.cancel()
    const attempt = ++revision.current
    auto.current = false
    try {
      if (restoring) {
        const { devices: available } = await listDevices()
        if (attempt !== revision.current) return
        if (!available?.some(device => device.id === id)) {
          trail.visit({}, true)
          warn('PC unavailable. Choose a PC to reconnect.')
          return
        }
      }
      const key = await pairing(id)
      if (attempt !== revision.current) return
      if (key && !(restoring && key.invite)) {
        warn('')
        needLink(false)
        if (!restoring) trail.visit({ pc: id })
        select(id)
      } else {
        if (restoring) trail.visit({}, true)
        needLink(true)
        warn(homeScreenApp()
          ? 'This app is not paired with the PC. Open Settings → Remote control on the PC and paste its pairing link below.'
          : 'Open Settings → Remote control on the PC and scan its QR code.')
      }
    } catch (error) {
      if (attempt !== revision.current) return
      if (restoring) trail.visit({}, true)
      if (isInvalid(error)) needLink(true)
      warn(keyProblem(error))
    }
  }

  function manage(trigger: HTMLButtonElement, device: Device, revoke: boolean) {
    if (posting) return
    const { id, online } = device
    confirmation.ask({
      trigger, target: 'PC · ' + id.slice(0, 8),
      title: revoke ? 'Disconnect all phones?' : 'Unpair this browser?',
      detail: revoke
        ? 'Revoking this PC disconnects every phone. You’ll need to register the PC again to restore access.'
        : 'Delete this browser’s key for this PC. You’ll need to pair again to connect.',
      action: revoke ? 'Revoke PC' : 'Unpair browser',
      stillValid: (rows) => rows.some((d) => d.id === id && d.online === online),
      accept: async () => {
        revision.current++
        auto.current = false
        lock('access')
        await stopNotifications(id)
        try {
          if (revoke) await post('revoke', id)
        } catch {
          lock(undefined)
          warn('Sign in again')
          return
        }
        try {
          await forget(id)
          reload()
        } catch {
          lock(undefined)
          warn(storageAdvice)
        }
      },
    })
  }

  function follow(hash: string) {
    cancel('')
    try {
      const next = openInvitation(hash)
      if (next.auth === 'start') return signIn()
      auto.current = !next.problem
      warn(next.problem ?? '')
      needLink(!!next.problem)
      setInvite(next.invitation)
    } catch {
      warn(storageAdvice)
    }
  }

  useEffect(() => {
    // A scanner can reuse an existing tab or app window, where hash navigation does not reload the app.
    function openChat(route: ReturnType<typeof fromNotification>) {
      if (!route?.pc || (!route.notice && !route.alertAccount && !route.adminWait)) return
      if (posting || (invite && (!pc || pendingPair(pc)))) return warn('Finish the current step before opening a chat.')
      if (expired && !pc) {
        remember(route)
        return signIn()
      }
      const { pc: id, notice, alertAccount, adminWait } = route
      const open = () => {
        if (id === pc) return receive({ notice, alertAccount, adminWait })
        cancel('')
        trail.visit({ pc: id })
        trail.visit(route)
        void connect(id, true)
      }
      if (!unsaved() && !document.querySelector('dialog[open]')) return open()
      scanned.cancel()
      scanned.ask({
        title: adminWait ? 'View administrator requests?' : alertAccount ? 'View account usage?' : 'Open the chat that needs input?', target: 'PC · ' + id.slice(0, 8),
        detail: id === pc ? 'This closes open panels. Unfinished steps may be lost.' :
          'Switching PCs discards unsent drafts, files and unfinished steps.',
        action: adminWait ? 'View requests' : alertAccount ? 'View account' : 'Open chat', dismiss: 'Stay here', accept: open,
      })
    }
    function message(event: MessageEvent) {
      if (event.origin !== location.origin) return
      if (event.data?.checkInput || event.data?.checkAccount || event.data?.checkAdmin) {
        event.ports[0]?.postMessage(pc === (event.data.checkAdmin ?? event.data.checkAccount ?? event.data.checkInput) ? 'matching' : 'ready')
        return
      }
      openChat(fromNotification(event.data?.input))
    }
    function scan() {
      const hash = location.hash
      if (!hash) return
      history.replaceState(history.state, '', '/')
      trail.visit(trail.current, true)
      if (fromNotification(hash)) return openChat(fromNotification(hash))
      if (posting) return warn('SwarmTerm was busy with another step. Scan the code again.')
      if (!pc) return follow(hash)
      // Nothing else is worth a session. `#reauth` belongs in a new window,
      // and the session still offers sign-in in this one.
      if (!isPairingLink(hash)) return
      // The link stays in this closure. Opening it now would replace the
      // credentials of a pairing that the user may want to keep.
      scanned.cancel()
      scanned.ask({
        title: 'Leave this session and use the scanned link?', target: 'PC · ' + pc.slice(0, 8),
        // Said every time: an open editor or form can hold work as well.
        detail: 'This disconnects the phone from the current PC and discards unsent drafts, selected files ' +
          'and unfinished steps in this window.',
        action: 'Use scanned link', dismiss: 'Stay here', accept: () => follow(hash),
      })
    }
    window.addEventListener('hashchange', scan)
    let worker: ServiceWorkerContainer | undefined
    try { worker = navigator.serviceWorker } catch { /* Site data blocked. */ }
    worker?.addEventListener?.('message', message)
    return () => {
      window.removeEventListener('hashchange', scan)
      worker?.removeEventListener?.('message', message)
    }
  }, [pc, posting, invite, expired])

  useEffect(() => {
    if (!invite || pc || posting) return
    const timer = setTimeout(
      () => cancel(invite.kind === 'pair' ? setupStopped : invalidLink, discardCredentials),
      invite.expires - Date.now(),
    )
    return () => clearTimeout(timer)
  }, [invite, pc, posting])

  useEffect(() => {
    if (pc || posting) return
    let alive = true
    let loading = false
    async function load() {
      if (loading) return
      loading = true
      const attempt = revision.current
      const stale = () => !alive || attempt !== revision.current
      try {
        const { status, devices: rows } = await listDevices()
        if (stale()) return
        if (status === 401) {
          confirmation.update()
          // Only a new visit may initiate SSO automatically. A background
          // poll must never undo a sign-out, even without storage events.
          if (!checked.current && auto.current) {
            if (destination.current) remember(destination.current)
            return signIn()
          }
          setExpired(true)
          return
        }
        if (!rows) throw Error()
        checked.current = true
        setExpired(false)
        confirmation.update(rows)
        set(rows)
        show(true)
        if (!auto.current) return
        if (invite) {
          // A registered PC may need another desktop poll before coming online.
          // Never substitute another device, even when only one is currently listed.
          if (invite.kind === 'pair' && rows.some((d) => d.id === invite.target && d.online)) {
            if (!pendingPair(invite.target)) return cancel(setupStopped, discardCredentials)
            auto.current = false
            warn('')
            trail.visit({ pc: invite.target })
            select(invite.target)
          }
          return
        }
        if (destination.current?.pc) {
          const route = destination.current
          destination.current = undefined
          return void connect(route.pc!, true)
        }
        let target
        try {
          target = localStorage.getItem('pc') ?? (rows.length === 1 ? rows[0].id : '')
        } catch {
          auto.current = false
          warn(storageAdvice)
          return
        }
        if (target && rows.some((d) => d.id === target && d.online)) await connect(target)
      } catch {
        if (!stale()) {
          confirmation.update()
          warn('Cannot reach SwarmTerm. Check your connection.')
        }
      } finally {
        loading = false
      }
    }
    void load()
    const timer = setInterval(load, invite?.kind === 'pair' ? 2000 : 5000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [pc, invite, posting])

  if (expired && !pc) return (
    <div className="auth-card">
      <h1>SwarmTerm Remote</h1>
      <p role="alert">Session ended. Sign in to continue.</p>
      <button className="primary" onClick={signIn}>Sign in</button>
    </div>
  )
  if (pc) return <>{scanned.dialog}<Session key={pc} pc={pc} incoming={incoming} leave={cancel} /></>
  return (
    <section className="computers">
      {confirmation.dialog}
      {scanned.dialog}
      <header>
        <span className="brand"><SquareTerminal aria-hidden="true" size={22} />SwarmTerm</span>
        <button disabled={posting === 'logout' || posting === 'access'} onClick={e => confirmation.ask({
          trigger: e.currentTarget, title: 'Sign out of Remote?', target: 'All Remote tabs in this browser',
          detail: 'Copy any unsent drafts first. Signing out closes access in these tabs and discards their drafts.',
          action: 'Sign out', accept: () => void signOut(),
        })}>
          <LogOut size={16} aria-hidden="true" />Sign out
        </button>
      </header>
      <article>
        <div className="computer-heading">
          <h1>Your computers</h1>
          <SettingsScope><SettingsButton icon /></SettingsScope>
        </div>
        {posting === 'access' && <p role="status">Updating access…</p>}
        {!loaded && !error && <p>Checking connection…</p>}
        {error && <p role="alert">{error}</p>}
        {invite?.kind === 'pair' && (
          <div className="enrollment">
            <MonitorSmartphone size={30} aria-hidden="true" />
            <h2>Waiting for your PC</h2>
            <p>Keep SwarmTerm running. When the pairing code appears, compare it and approve it on your PC.</p>
            <p>If no code appears, check the PC’s connection or cancel and get a new QR code.</p>
            <InstallFirst />
            <button onClick={() => cancel('Pairing cancelled. Connect with a saved key or a new code.')}>
              Cancel pairing
            </button>
          </div>
        )}
        {loaded && invite && invite.kind !== 'pair' && (
          <div className="enrollment">
            <MonitorSmartphone size={30} aria-hidden="true" />
            <h2>Check the code on your PC</h2>
            <p>Only register your own PC. This code must match the one in Remote control settings.</p>
            <InstallFirst />
            <b>{invite.code}</b>
            <div className="registration-actions">
              <button onClick={() => cancel('')}>Cancel</button>
              <button className="primary" disabled={!!posting} onClick={() => void register()}>
                Register this PC
              </button>
            </div>
          </div>
        )}
        {loaded && !devices.length && !invite && !posting && (
          <div className="empty-devices">
            <MonitorSmartphone size={30} aria-hidden="true" />
            <h2>Connect your first PC</h2>
            <p>On your PC, open SwarmTerm → Settings → Remote control. Enable remote control{homeScreenApp() ? ' to see the QR code.' : ' and scan the QR code with this phone.'}</p>
          </div>
        )}
        {!invite && !posting && devices.map((d) => (
          <div key={d.id} className="device">
            <div className="device-header">
              <Monitor size={22} aria-hidden="true" />
              <div>
                <h2>PC · {d.id.slice(0, 8)}</h2>
                <small className={d.online ? 'online' : ''}>
                  {d.online ? 'Online' : <>
                    Offline<br />Last seen <time title={new Date(d.seen).toLocaleString()}>
                      {new Date(d.seen).toDateString() === new Date().toDateString()
                        ? new Date(d.seen).toLocaleTimeString(undefined, { timeStyle: 'short' })
                        : new Date(d.seen).toLocaleDateString(undefined, { dateStyle: 'short' })}
                    </time>
                  </>}
                </small>
              </div>
              <button className="primary" disabled={!d.online} onClick={() => void connect(d.id)}>
                Connect<ArrowRight size={16} aria-hidden="true" />
              </button>
            </div>
            <details>
              <summary>Manage access</summary>
              {!d.online && <p>Last seen {new Date(d.seen).toLocaleString()}</p>}
              <button aria-haspopup="dialog" onClick={(e) => manage(e.currentTarget, d, false)}>
                Unpair browser
              </button>
              <button className="danger" aria-haspopup="dialog" onClick={(e) => manage(e.currentTarget, d, true)}>
                Revoke PC
              </button>
            </details>
          </div>
        ))}
        {/* A scanned link never opens in the Home Screen app, so there it is always at hand. */}
        {loaded && !invite && !posting && (!devices.length || unpaired || homeScreenApp()) && <>
          <InstallFirst />
          <PasteLink open={follow} />
        </>}
      </article>
    </section>
  )
}

// The SSO callback always returns to /. Mark only the new tab so it never
// competes with the original session for the PC's single browser connection.
function start() {
  const root = document.getElementById('root')!
  function notice(message: string) {
    createRoot(root).render(<div className="auth-card">
      <h1>SwarmTerm Remote</h1>
      <p role="status">{message}</p>
    </div>)
  }
  const hash = location.hash
  history.replaceState(null, '', '/')
  try {
    const pending = takeReturn()
    const alert = fromNotification(hash)
    const { invitation, problem, auth } = openInvitation(alert ? '' : hash)
    if (auth === 'start') {
      signIn()
      return
    }
    if (auth === 'return') {
      notice('Return to your original tab to reconnect. You can close this tab.')
      return
    }
    const route = !problem && !invitation && (alert ?? (!hash && pending))
    trail.visit({})
    if (route && route.pc) {
      if (route.target || route.notice || route.alertAccount || route.adminWait || route.recentId) trail.visit({ pc: route.pc, saved: route.saved })
      trail.visit(route)
    }
    createRoot(root).render(<ResumeProvider><UpdateNotice /><InstallHint /><Home stayHome={!!route && !route.pc} invitation={invitation} problem={problem} /></ResumeProvider>)
  } catch {
    notice(storageAdvice)
  }
}
start()
