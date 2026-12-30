import { digest } from '../../src/remote/protocol'

// Keep the existing registrations so an upgrade cannot revoke a user's subscription.
// Each account policy shares one registration, regardless of the number of events.
export const kinds = {
  waiting: 'An agent waits for an answer',
  admin: 'An agent asks for administrator access',
  account: 'Account notifications',
}
export type Kind = keyof typeof kinds
export const all = Object.keys(kinds) as Kind[]
export const scope = (kind: Kind) => '/notify/' + kind + '/'

export async function registrationFor(kind: Kind) {
  const found = await navigator.serviceWorker.getRegistration(scope(kind))
  // Without one of ours the browser returns any registration with a wider scope.
  return found?.scope === new URL(scope(kind), location.href).href ? found : undefined
}

export async function subscription(kind: Kind) {
  const registration = await registrationFor(kind)
  return { registration, current: await registration?.pushManager.getSubscription() }
}

// Only suppress pushes to this installation. Never put a push URL in the
// relay stream. No registrations is different from a legacy client.
export async function recipients() {
  if (!('serviceWorker' in navigator) || typeof Notification === 'undefined' || Notification.permission !== 'granted')
    return []
  const active = await Promise.allSettled(all.map(async kind => {
    const { current } = await subscription(kind)
    return current ? digest(current.endpoint) : undefined
  }))
  return active.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : [])
}
