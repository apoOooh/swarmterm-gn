import { showNames } from './notification-labels'
import { valid } from '../../src/remote/channel'
import { MAX_NOTICE_CHECK } from '../../src/remote/protocol'
import { send, type Client } from './client'

// One service worker registration per kind, each with a push subscription of
// its own. The scope also works for older PCs that send empty notifications.
export const kinds = {
  waiting: 'An agent waits for an answer',
  admin: 'An agent asks for administrator access',
}
export type Kind = keyof typeof kinds
const all = Object.keys(kinds) as Kind[]
const scope = (kind: Kind) => '/notify/' + kind + '/'

/** `install`: Safari on iPhone and iPad has push only for Home Screen pages. */
export function pushSupport(): 'ready' | 'blocked' | 'install' | 'unsupported' {
  if ('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)
    return Notification.permission === 'denied' ? 'blocked' : 'ready'
  return (navigator as { standalone?: boolean }).standalone === false ? 'install' : 'unsupported'
}

async function registrationFor(kind: Kind) {
  const found = await navigator.serviceWorker.getRegistration(scope(kind))
  // Without one of ours the browser returns any registration with a wider scope.
  return found?.scope === new URL(scope(kind), location.href).href ? found : undefined
}

async function subscription(kind: Kind) {
  const registration = await registrationFor(kind)
  return { registration, current: await registration?.pushManager.getSubscription() }
}

/** A worker can wake the page but cannot authorize dismissal. Only the same
 * authenticated connection that advertised checks can do that. */
export function watchNotices(pc: string, client: Pick<Client, 'request'>, current: () => boolean) {
  let stopped = false
  let checking = false
  let again = false
  const active = () => !stopped && current()
  async function inspect(kind: Kind) {
    const registration = await registrationFor(kind)
    if (!active() || !registration?.getNotifications) return
    const shown = new Map<string, Notification>()
    for (const n of await registration.getNotifications()) {
      const wait = n?.data?.wait
      if (valid(wait) && n.data.pc === pc && n.tag === kind + ':' + pc + ':' + wait) shown.set(wait, n)
    }
    const tokens = [...shown.keys()]
    for (let i = 0; i < tokens.length && active(); i += MAX_NOTICE_CHECK) {
      const waits = tokens.slice(i, i + MAX_NOTICE_CHECK)
      const { error, settled } = await client.request({ op: 'notices.check', checks: { pc, kind, waits } })
      if (!active() || error !== undefined || settled?.pc !== pc || settled.kind !== kind || !Array.isArray(settled.waits) ||
          settled.waits.length > waits.length || !settled.waits.every(wait => waits.includes(wait)) ||
          new Set(settled.waits).size !== settled.waits.length) return
      // Tags are unique per wait. Never look up a replacement by chat.
      for (const wait of settled.waits) shown.get(wait)!.close()
    }
  }
  async function check() {
    if (!active() || !valid(pc) || !worker ||
        typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    if (checking) {
      again = true
      return
    }
    checking = true
    try {
      do {
        again = false
        // Some browsers can show a notification but cannot list or close it.
        await Promise.allSettled(all.map(inspect))
      } while (again && active())
    } finally { checking = false }
  }
  const wake = () => { if (document.visibilityState === 'visible') void check() }
  const pushed = (e: MessageEvent) => { if (e.data?.checkWaits === pc) void check() }
  let worker: ServiceWorkerContainer | undefined
  try { worker = navigator.serviceWorker } catch { /* Site data blocked. */ }
  worker?.addEventListener?.('message', pushed)
  document.addEventListener('visibilitychange', wake)
  window.addEventListener('pageshow', wake)
  window.addEventListener('focus', wake)
  window.addEventListener('online', wake)
  return {
    check,
    stop() {
      stopped = true
      worker?.removeEventListener?.('message', pushed)
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('pageshow', wake)
      window.removeEventListener('focus', wake)
      window.removeEventListener('online', wake)
    },
  }
}

/** The gateway's public key, or why there is none. */
export async function pushKey(): Promise<string | 'signed-out' | 'old-gateway'> {
  const response = await fetch('/api/push', { cache: 'no-store', signal: AbortSignal.timeout(6000) })
  if (response.status === 401) return 'signed-out'
  if (response.status === 403 || response.status === 404) return 'old-gateway'
  if (!response.ok) throw Error()
  return (await response.json()).key
}

export async function enabledKinds(pc: string) {
  // An installed app can need a permission of its own. Without it nothing is
  // shown, even if a subscription is left over from the browser.
  if (Notification.permission !== 'granted') return []
  const on = await Promise.all(all.map(async kind => {
    const { registration, current } = await subscription(kind)
    // The browser itself may look for a new worker only once it shows a notification.
    void registration?.update().catch(() => {})
    if (!current) return false
    const response = await send('push/status', { id: pc, kind, endpoint: current.endpoint, keys: current.toJSON?.().keys }, 6000)
    if (!response.ok) throw Error()
    return (await response.json()).on === true
  }))
  return all.filter((_, i) => on[i])
}

const bytes = (key: string) => Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
function sameKey(current: PushSubscription, key: Uint8Array) {
  const used = current.options.applicationServerKey
  return !!used && String(new Uint8Array(used)) === String(key)
}

function activated(registration: ServiceWorkerRegistration) {
  const worker = registration.installing ?? registration.waiting ?? registration.active
  return new Promise<void>((resolve, reject) => {
    const check = () => {
      if (!worker || worker.state === 'redundant') reject(Error())
      else if (worker.state === 'activated') resolve()
    }
    worker?.addEventListener('statechange', check)
    check()
  })
}

/** Call from a tap. Returns false if the browser refused permission. */
export async function turnOn(kind: Kind, pc: string, gatewayKey: string) {
  // Nothing may be awaited before this, or Safari no longer sees the tap.
  if (await Notification.requestPermission() !== 'granted') return false
  const registration = await navigator.serviceWorker.register('/sw.js', { scope: scope(kind), updateViaCache: 'none' })
  await activated(registration)
  const key = bytes(gatewayKey)
  let current = await registration.pushManager.getSubscription()
  // A gateway with a new key cannot reach a subscription made for the old one.
  if (current && !sameKey(current, key)) {
    await current.unsubscribe()
    current = null
  }
  current ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
  const response = await send('push/subscribe', { id: pc, kind, endpoint: current.endpoint, keys: current.toJSON?.().keys })
  if (!response.ok) throw Error()
  return true
}

/**
 * Without `pc` for every PC. With `force` it ends even if the gateway did not
 * confirm. Other PCs then lose this browser too and show their switch as off.
 */
export async function turnOff(kind: Kind, pc?: string, force = !pc) {
  if (kind === 'waiting') await showNames(pc, false).catch(() => {})
  const { registration, current } = await subscription(kind)
  if (!current) return
  const response = await send('push/unsubscribe', { id: pc, endpoint: current.endpoint }, 6000).catch(() => undefined)
  if (response?.ok) {
    // Another PC may still use it.
    if ((await response.json().catch(() => ({}))).left) return
  } else if (!force) throw Error()
  // The push service refuses the endpoint from now on, even if the gateway did not hear of it.
  await current.unsubscribe()
  await registration?.unregister()
}

/** Before signing out or unpairing. Never fails and never takes long. */
export async function stopNotifications(pc?: string) {
  if (!('serviceWorker' in navigator)) return
  await Promise.race([
    Promise.allSettled(all.map(kind => turnOff(kind, pc, true))),
    new Promise(resolve => window.setTimeout(resolve, 8000)),
  ])
}

export const sendTest = async (kind: Kind, pc: string) => {
  const { current } = await subscription(kind)
  return current ? (await send('push/test', { id: pc, kind, endpoint: current.endpoint })).status : 404
}
