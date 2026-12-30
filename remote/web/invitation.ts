import { valid } from '../../src/remote/channel'

const fields = ['enroll', 'setup', 'pair'] as const
const expiresKey = 'invitationExpires'
const progressKey = 'setupInProgress'
const invalid = new Error('Invalid invitation')
export const isInvalid = (error: unknown) => error === invalid

export const invalidLink = 'Link expired or invalid. On your PC, open Settings → Remote control for a fresh link or QR code.'
export const setupStopped = 'Pairing stopped. Choose Pair a phone in Remote control settings and scan the new code.'
const interruptedSetup =
  'Setup interrupted. Check Remote control on the PC and scan its QR code, or connect to a saved PC.'

// Only a comparison prefix or target PC ID reaches the UI. The tab holds the
// two credentials across the SSO redirect, never localStorage or a query string.
export type Invitation =
  | { kind: 'enroll' | 'setup'; code: string; expires: number }
  | { kind: 'pair'; target: string; expires: number }

export function discardCredentials() {
  for (const field of [...fields, expiresKey, 'reauth']) sessionStorage.removeItem(field)
}

export function clearInvitation() {
  discardCredentials()
  sessionStorage.removeItem(progressKey)
}

export function setupInProgress() {
  return sessionStorage.getItem(progressKey) === '1'
}

// Never replay a spent credential. A reload before registration or key storage
// completes must also suppress automatic selection of the previously saved PC.
export function consumeInvitation() {
  try {
    sessionStorage.setItem(progressKey, '1')
    if (!setupInProgress()) throw new DOMException('Storage unavailable')
  } finally {
    discardCredentials()
  }
}

function credentials() {
  const present = fields.filter((name) => sessionStorage.getItem(name) !== null)
  if (!present.length) return
  if (present.length !== 1) throw invalid
  const kind = present[0]
  const expires = Number(sessionStorage.getItem(expiresKey))
  if (!Number.isSafeInteger(expires) || expires <= Date.now()) throw invalid
  return { ...parse(kind, sessionStorage.getItem(kind)!), expires }
}

function parse(kind: typeof fields[number], value: string) {
  const parts = value.split('.')
  const [id, secret, mode] = parts
  const numbered = kind === 'pair' && mode === 'setup'
  const length = kind === 'enroll' ? 1 : numbered ? 3 : 2
  if (!valid(id) || parts.length !== length || (length > 1 && (!valid(secret) || id === secret))) throw invalid
  return { kind, id, secret, numbered }
}

function store(kind: typeof fields[number], value: string) {
  parse(kind, value)
  const expires = Date.now() + (kind === 'pair' ? 120000 : 180000)
  sessionStorage.setItem(expiresKey, String(expires))
  sessionStorage.setItem(kind, value)
  if (sessionStorage.getItem(kind) !== value || sessionStorage.getItem(expiresKey) !== String(expires))
    throw new DOMException('Storage unavailable')
  return expires
}

/** Looks like a link from the PC. `openInvitation` decides whether it is a good one. */
export const isPairingLink = (hash: string) => fields.some(field => hash.startsWith('#' + field + '='))

/** The part after `#` of a pasted link from this site. Like a scan, it still has to pass `openInvitation`. */
export function pastedLink(text: string) {
  try {
    const { origin, pathname, search, username, password, hash } = new URL(text.trim())
    if (origin !== location.origin || pathname !== '/' || search || username || password || !isPairingLink(hash)) return
    return hash
  } catch {
    // Never pass the text on, not even in an error.
  }
}

type Entry = { invitation?: Invitation; problem?: string; auth?: 'start' | 'return' }

export function openInvitation(hash: string): Entry {
  try {
    if (hash) {
      // A new scan replaces all earlier credentials, including unfinished sign-in.
      clearInvitation()
      if (hash === '#reauth') {
        sessionStorage.setItem('reauth', '1')
        return { auth: 'start' }
      }
      // The ".setup" marker is internal and must not be accepted from a URL.
      const [kind, value, ...extra] = hash.slice(1).split('=')
      if ((kind !== 'enroll' && kind !== 'setup' && kind !== 'pair') ||
        !value || extra.length || value.split('.').length > 2) throw invalid
      store(kind, value)
    }
    const current = credentials()
    if (sessionStorage.getItem('reauth')) {
      if (current) throw invalid
      clearInvitation()
      return { auth: 'return' }
    }
    if (!current) return setupInProgress() ? { problem: interruptedSetup } : {}
    const { kind, id, expires } = current
    return { invitation: kind === 'pair' ? { kind, target: id, expires } : { kind, code: id.slice(0, 8), expires } }
  } catch (error) {
    discardCredentials()
    if (error === invalid) return { problem: invalidLink }
    throw error
  }
}

export function takeRegistration(invitation: Invitation) {
  const current = credentials()
  if (!current || current.kind === 'pair' || invitation.kind === 'pair' ||
    invitation.kind !== current.kind || invitation.expires !== current.expires ||
    invitation.code !== current.id.slice(0, 8)) throw invalid
  consumeInvitation()
  return current
}

export function beginPairing(device: string, secret: string): Invitation {
  discardCredentials()
  const expires = store('pair', device + '.' + secret + '.setup')
  return { kind: 'pair', target: device, expires }
}

export function pendingCredentials(id?: string) {
  const current = credentials()
  if (current?.kind === 'pair' && (!id || id === current.id)) return current
}
