import { all, registrationFor, subscription, scope, type Kind } from './push-subscription'
import { clearFilters, parsePolicy, type Policies, type Policy } from './notification-policy'
import { showAccountNames, showNames } from './notification-labels'
import { valid } from '../../src/remote/channel'
import { MAX_NOTICE_CHECK } from '../../src/remote/protocol'
import { send, type Client } from './client'

/** `install`: Safari on iPhone and iPad has push only for Home Screen pages. */
export function pushSupport(): 'ready' | 'blocked' | 'install' | 'unsupported' {
  if ('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)
    return Notification.permission === 'denied' ? 'blocked' : 'ready'
  return (navigator as { standalone?: boolean }).standalone === false ? 'install' : 'unsupported'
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
      if (!valid(wait) || n.data.pc !== pc) continue
      const { account, window } = n.data
      const quota = kind === 'account' && valid(account) && (window === 'five' || window === 'week') &&
        n.tag === 'account:' + pc + ':' + account + ':' + window
      if (quota || n.tag === kind + ':' + pc + ':' + wait) shown.set(wait, n)
    }
    const tokens = [...shown.keys()]
    for (let i = 0; i < tokens.length && active(); i += MAX_NOTICE_CHECK) {
      const waits = tokens.slice(i, i + MAX_NOTICE_CHECK)
      const { error, settled } = await client.request({ op: 'notices.check', checks: { pc, kind, waits } })
      if (!active() || error !== undefined || settled?.pc !== pc || settled.kind !== kind || !Array.isArray(settled.waits) ||
          settled.waits.length > waits.length || !settled.waits.every(wait => waits.includes(wait)) ||
          new Set(settled.waits).size !== settled.waits.length) return
      // A newer quota alert can reuse a tag while this check is in flight.
      // Re-read and compare its exact wait token before touching that card.
      for (const wait of settled.waits) {
        const original = shown.get(wait)!
        if (kind === 'account' && original.data.window) {
          const cards = await registration.getNotifications({ tag: original.tag })
          if (!active()) return
          cards.find(n => n.tag === original.tag && n.data?.pc === pc && n.data?.wait === wait)?.close()
        } else original.close()
      }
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

export async function pushKey(): Promise<{ key: string; advanced: boolean } | 'signed-out' | 'old-gateway'> {
  const response = await fetch('/api/push', { cache: 'no-store', signal: AbortSignal.timeout(6000) })
  if (response.status === 401) return 'signed-out'
  if (response.status === 403 || response.status === 404) return 'old-gateway'
  if (!response.ok) throw Error()
  const { key, alerts } = await response.json()
  if (!key || typeof key !== 'string') throw Error()
  return { key, advanced: alerts === 1 }
}

export async function enabledKinds(pc: string, advanced = true): Promise<Policies> {
  const on: Policies = {}
  if (Notification.permission !== 'granted') return on
  await Promise.all(all.map(async kind => {
    if (!advanced && kind === 'account') return
    const { registration, current } = await subscription(kind)
    void registration?.update().catch(() => {})
    if (!current) return
    const response = await send('push/status', { id: pc, kind, endpoint: current.endpoint, keys: current.toJSON?.().keys }, 6000)
    if (!response.ok) throw Error()
    const { on: enabled, policy } = await response.json()
    if (enabled === true) on[kind] = parsePolicy(kind, policy)
  }))
  return on
}

export class CapacityError extends Error {}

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
export async function turnOn(kind: Kind, pc: string, gatewayKey: string, policy?: Policy) {
  // Nothing may be awaited before this, or Safari no longer sees the tap.
  if (Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted') return false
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
  window.dispatchEvent(new Event('push-changed'))
  const response = await send('push/subscribe', { id: pc, kind, endpoint: current.endpoint, keys: current.toJSON?.().keys, policy })
  if (response.status === 409) throw new CapacityError()
  if (!response.ok) throw Error()
  return true
}

/**
 * Without `pc` for every PC. With `force` it ends even if the gateway did not
 * confirm. Other PCs then lose this browser too and show their switch as off.
 */
export async function turnOff(kind: Kind, pc?: string, force = !pc) {
  if (kind === 'account') await showAccountNames(pc, false).catch(() => {})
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
  window.dispatchEvent(new Event('push-changed'))
}

/** Before signing out or unpairing. Never fails and never takes long. */
export async function stopNotifications(pc?: string) {
  clearFilters(pc)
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
