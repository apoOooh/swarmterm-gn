import { useState, useSyncExternalStore } from 'react'

// An installed window can stay open for days and has no reload control. Look
// for a new version when the user returns, but never load it unasked.
const CHECK_MS = 5 * 60000

/** Names contain a hash, so the page's own files identify its version. Empty without a build. */
function version(page: Document) {
  const files = [...page.querySelectorAll('script[type="module"][src], link[rel="stylesheet"][href]')]
    .map(file => file.getAttribute('src') ?? file.getAttribute('href')!)
    .filter(file => /^\/assets\/[\w.-]+$/.test(file))
  return files.some(file => file.endsWith('.js')) ? files.sort().join() : ''
}
const running = version(document)

/** The version that a reload would load. Fails for anything but this app's page. */
async function served() {
  const response = await fetch('/', { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(6000) })
  if (!response.ok) throw Error()
  const found = version(new DOMParser().parseFromString(await response.text(), 'text/html'))
  if (running && !found) throw Error()
  return found
}

export const unreachable = 'Cannot reach SwarmTerm. Check your connection.'
/** Probe before leaving the page: an app window without a connection ends on an error page. */
export function useReachable() {
  const [checking, check] = useState(false)
  async function reachable() {
    check(true)
    const found = await served().then(() => true, () => false)
    check(false)
    return found
  }
  return { checking, reachable }
}

let checked = Date.now()
let checking = false
let latest = running
let dismissed = ''
const listeners = new Set<() => void>()
const announce = () => listeners.forEach(listener => listener())
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

async function check() {
  if (!running || checking || document.hidden || Date.now() - checked < CHECK_MS) return
  checking = true
  try {
    latest = await served()
    checked = Date.now()
    announce()
  } catch {
    // Often the network is not back yet. The next return tries again.
  } finally {
    checking = false
  }
}
document.addEventListener('visibilitychange', () => void check())

export function dismissUpdate() {
  dismissed = latest
  announce()
}
/** `dismissed` hides the notice, not the update itself. */
export function useUpdate(): 'none' | 'ready' | 'dismissed' {
  return useSyncExternalStore(subscribe, () =>
    latest === running ? 'none' : latest === dismissed ? 'dismissed' : 'ready')
}
