import './style.css'
import { createRoot } from 'react-dom/client'
import { useEffect, useRef, useState } from 'react'
import { ArrowRight, LogOut, Monitor, MonitorSmartphone, SquareTerminal } from 'lucide-react'
import { post, pairing, forget, pendingPair, storageAdvice, type Device } from './client'
import { Session } from './session'
import { valid } from '../../src/remote/channel'

// Some mobile browsers resize only the visual viewport for the keyboard.
const viewport = window.visualViewport
function updateViewport() {
  if (viewport && viewport.scale !== 1) return
  const height = viewport?.height ?? window.innerHeight
  document.documentElement.style.setProperty('--height', height + 'px')
  document.documentElement.classList.toggle('short-viewport', height <= 380)
}
const resizeTarget = viewport ?? window
resizeTarget.addEventListener('resize', updateViewport)
updateViewport()

const signIn = () => location.assign('/auth/login')
const reload = () => location.reload()

function Home({ enrollment }: { enrollment: string | null }) {
  const [devices, set] = useState<Device[]>([])
  const [error, warn] = useState('')
  const [pc, select] = useState('')
  const [enroll, enrolling] = useState(enrollment)
  const [loaded, show] = useState(false)
  const auto = useRef(true)
  async function connect(id: string) {
    auto.current = false
    try {
      if (await pairing(id)) {
        warn('')
        select(id)
      } else warn('Open Settings → Remote control on the PC and scan its QR code.')
    } catch {
      warn(storageAdvice)
    }
  }
  function forgetPhone(id: string) {
    return forget(id).then(reload).catch(() => warn(storageAdvice))
  }
  function clear(field: 'pair' | 'enroll') {
    try {
      sessionStorage.removeItem(field)
      return true
    } catch {
      warn(storageAdvice)
      return false
    }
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
          let target
          try {
            target = sessionStorage.getItem('pair')?.split('.')[0] ??
              localStorage.getItem('pc') ?? (rows.length === 1 ? rows[0].id : '')
          } catch {
            auto.current = false
            warn(storageAdvice)
            return
          }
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
    <section className="computers">
      <header>
        <span className="brand"><SquareTerminal aria-hidden="true" size={22} />SwarmTerm</span>
        <button
          onClick={() =>
            post('logout')
              .then(() => location.assign('/signed-out.html'))
              .catch(() => warn('Logout failed'))
          }
        >
          <LogOut size={16} aria-hidden="true" />Sign out
        </button>
      </header>
      <article>
        <h1>Your computers</h1>
        {!loaded && !error && <p>Checking connection…</p>}
        {error && <p role="alert">{error}</p>}
        {pendingPair() && (
          <button onClick={() => {
            if (!clear('pair')) return
            auto.current = false
            warn('Pairing cancelled. Connect with a saved key or scan a new code.')
          }}>Cancel pairing</button>
        )}
        {loaded && enroll && valid(enroll) && (
          <div className="enrollment">
            <MonitorSmartphone size={30} aria-hidden="true" />
            <h2>Check the code on your PC</h2>
            <p>Only register your own PC. This code must match the one in Remote control settings.</p>
            <b>{enroll.slice(0, 8)}</b>
            <button
              className="primary"
              onClick={() =>
                post('enroll', enroll)
                  .then(() => {
                    if (!clear('enroll')) return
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
                if (!clear('enroll')) return
                enrolling(null)
              }}
            >
              Cancel
            </button>
          </div>
        )}
        {loaded && !devices.length && !enroll && (
          <div className="empty-devices">
            <MonitorSmartphone size={30} aria-hidden="true" />
            <p>Enable remote control in SwarmTerm settings on your PC to get started.</p>
          </div>
        )}
        {devices.map((d) => (
          <div key={d.id} className="device">
            <div className="device-header">
              <Monitor size={22} aria-hidden="true" />
              <div>
                <h2>PC · {d.id.slice(0, 8)}</h2>
                <small className={d.online ? 'online' : ''}>
                  {d.online ? 'Online' : 'Last seen ' + new Date(d.seen).toLocaleString()}
                </small>
              </div>
              <button className="primary" disabled={!d.online} onClick={() => void connect(d.id)}>
                Connect<ArrowRight size={16} aria-hidden="true" />
              </button>
            </div>
            <details>
              <summary>Manage access</summary>
              <button
                onClick={() => {
                  if (confirm('Forget this browser key?')) void forgetPhone(d.id)
                }}
              >
                Forget phone
              </button>
              <button
                className="danger"
                onClick={() => {
                  if (confirm('Unregister this computer for all phones?'))
                    void post('revoke', d.id)
                      .then(() => forgetPhone(d.id))
                      .catch(() => warn('Sign in again'))
                }}
              >
                Revoke PC
              </button>
            </details>
          </div>
        ))}
      </article>
    </section>
  )
}

// The SSO callback always returns to /. Mark only the new tab so it never
// competes with the original session for the PC's single browser connection.
function start() {
  const root = document.getElementById('root')!
  const fragment = new URLSearchParams(location.hash.slice(1))
  history.replaceState(null, '', '/')
  try {
    for (const field of ['pair', 'enroll']) {
      const value = fragment.get(field)
      if (value) sessionStorage.setItem(field, value)
    }
    if (fragment.has('reauth')) {
      sessionStorage.setItem('reauth', '1')
      signIn()
      return
    }
    const returning = sessionStorage.getItem('reauth')
    sessionStorage.removeItem('reauth')
    if (returning && !fragment.has('pair') && !fragment.has('enroll')) {
      root.textContent = 'Return to your original tab to reconnect.'
      return
    }
    const enrollment = sessionStorage.getItem('enroll')
    createRoot(root).render(<Home enrollment={enrollment} />)
  } catch {
    root.textContent = storageAdvice
  }
}
start()
