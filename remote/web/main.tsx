import { createRoot } from 'react-dom/client'
import { useEffect, useRef, useState } from 'react'
import { post, pairing, forget, type Device } from './client'
import { Session } from './session'
import { valid } from '../../src/remote/channel'
import './style.css'

// Some mobile browsers resize only the visual viewport for the keyboard.
const viewport = window.visualViewport
if (viewport) {
  const resize = () => {
    if (viewport.scale === 1) document.documentElement.style.setProperty('--height', viewport.height + 'px')
  }
  viewport.addEventListener('resize', resize)
  resize()
}

const fragment = new URLSearchParams(location.hash.slice(1))
for (const field of ['pair', 'enroll']) {
  const v = fragment.get(field)
  if (v) sessionStorage.setItem(field, v)
}
history.replaceState(null, '', '/')
const signIn = () => location.assign('/auth/login')
const reload = () => location.reload()

function Home() {
  const [devices, set] = useState<Device[]>([])
  const [error, warn] = useState('')
  const [pc, select] = useState('')
  const [enroll, enrolling] = useState(sessionStorage.getItem('enroll'))
  const [loaded, show] = useState(false)
  const auto = useRef(true)
  async function connect(id: string) {
    auto.current = false
    const key = await pairing(id)
    if (key) {
      warn('')
      select(id)
    } else warn('Open Settings → Remote control on the PC and scan its QR code.')
  }
  useEffect(() => {
    if (pc) return
    let alive = true
    async function load() {
      try {
        const r = await fetch('/api/devices', { cache: 'no-store' })
        if (!alive) return
        if (r.status === 401) {
          signIn()
          return
        }
        if (!r.ok) throw Error()
        const rows: Device[] = await r.json()
        if (!alive) return
        set(rows)
        show(true)
        if (auto.current && !enroll) {
          const target =
            sessionStorage.getItem('pair')?.split('.')[0] ??
            localStorage.getItem('pc') ??
            (rows.length === 1 ? rows[0].id : '')
          if (rows.some((d) => d.id === target && d.online) && target) {
            auto.current = false
            await connect(target)
          }
        }
      } catch {
        warn('Cannot reach SwarmTerm. Check your connection.')
      }
    }
    void load()
    const timer = setInterval(load, 5000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [pc, enroll])
  if (pc)
    return (
      <Session
        key={pc}
        pc={pc}
        leave={(message) => {
          select('')
          warn(message)
        }}
      />
    )
  return (
    <section>
      <header>
        <b>SwarmTerm</b>
        <button
          onClick={() =>
            post('logout')
              .then(() => location.assign('/signed-out.html'))
              .catch(() => warn('Logout failed'))
          }
        >
          Sign out
        </button>
      </header>
      <article>
        <small>REMOTE CONTROL</small>
        <h1>Your computers</h1>
        {error && <p role="alert">{error}</p>}
        {sessionStorage.getItem('pair') && (
          <button onClick={() => {
            sessionStorage.removeItem('pair')
            auto.current = false
            warn('Pairing cancelled. Connect with a saved key or scan a new code.')
          }}>Cancel pairing</button>
        )}
        {loaded && enroll && valid(enroll) && (
          <div className="card">
            Only register your own PC. Check that its settings show <b>{enroll.slice(0, 8)}</b>.
            <button
              className="primary"
              onClick={() =>
                post('enroll', enroll)
                  .then(() => {
                    sessionStorage.removeItem('enroll')
                    enrolling(null)
                    warn('Return to SwarmTerm to pair your phone.')
                  })
                  .catch(() => warn('Enrollment expired. Turn off and enable again on the PC.'))
              }
            >
              Register this PC
            </button>
            <button
              onClick={() => {
                sessionStorage.removeItem('enroll')
                enrolling(null)
              }}
            >
              Cancel
            </button>
          </div>
        )}
        {loaded && !devices.length && !enroll && (
          <p>Enable remote control in SwarmTerm settings on your PC to get started.</p>
        )}
        {devices.map((d) => (
          <div key={d.id} className="card">
            <h2>PC · {d.id.slice(0, 8)}</h2>
            <p>{d.online ? 'Online' : 'Last seen ' + new Date(d.seen).toLocaleString()}</p>
            <button className="primary" disabled={!d.online} onClick={() => void connect(d.id)}>
              Connect
            </button>
            <button
              onClick={() => {
                if (confirm('Forget this browser key?')) void forget(d.id).then(reload)
              }}
            >
              Forget phone
            </button>
            <button
              onClick={() => {
                if (confirm('Unregister this computer for all phones?'))
                  void post('revoke', d.id)
                    .then(() => forget(d.id))
                    .then(reload)
                    .catch(() => warn('Sign in again'))
              }}
            >
              Revoke PC
            </button>
          </div>
        ))}
      </article>
    </section>
  )
}

// The SSO callback always returns to /. Mark only the new tab so it never
// competes with the original session for the PC's single browser connection.
if (fragment.has('reauth')) {
  sessionStorage.setItem('reauth', '1')
  signIn()
} else if (sessionStorage.getItem('reauth') && !fragment.has('pair') && !fragment.has('enroll')) {
  sessionStorage.removeItem('reauth')
  document.getElementById('root')!.textContent = 'Return to your original tab to reconnect.'
} else {
  sessionStorage.removeItem('reauth')
  createRoot(document.getElementById('root')!).render(<Home />)
}
