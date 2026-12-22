import { remoteSecret } from '@/tauri/remote'
import { writeClipboard } from '@/tauri/clipboard'
import { openUrl } from '@/tauri/opener'
import { create } from 'zustand'
import { channel, importSecret, random, valid, type Channel } from './channel'
import { clearPeerCatalogs, execute } from './api'
import { deliveryError } from './delivery-error'
import { isInput, logRefusal } from './input-log'
import { reason } from './reason'
import { type Request, type Response } from './protocol'
import { setupNumber } from './setup'

const origin = 'https://swarmterm.rudelbruder.de'
type Device = { id: string; token: string; secret?: string }
let device: Device | undefined
let enrollment: string | undefined
let setupSecret: string | undefined
const enrollmentLifetime = 180000
const registrationCheckTimeout = 10000
const pairingLifetime = 120000
let enrollmentUntil = 0
let signInAttempt = 0
let enrollmentTimer: ReturnType<typeof setTimeout> | undefined
type PairingMode = 'setup' | 'pair'
let pairing: { secret: string; expires: number; mode: PairingMode; joined: boolean } | undefined
let pairingTimer: ReturnType<typeof setTimeout> | undefined
let socket: WebSocket | undefined
let retry = 1000
let epoch = 0
let peer = 0
let approve: (() => void) | undefined
const state = create(() => ({
  status: 'Loading',
  enabled: false,
  paused: false,
  paired: false,
  pairingMode: undefined as PairingMode | undefined,
  code: '',
  signInNotice: '',
  checkingRegistration: false,
  connected: false,
  savingPair: false,
  pending: false,
  verification: '',
}))
export const useRemote = state
const patch = state.setState
let persisted = Promise.resolve('')
function save(d?: Device) {
  const value = d ? JSON.stringify(d) : ''
  persisted = persisted.catch(() => '').then(() => remoteSecret(value))
  return persisted
}
export async function startRemote() {
  if (device) return
  const version = ++epoch
  try {
    const raw = await remoteSecret()
    if (version !== epoch) return
    if (!raw) {
      patch({ status: 'Off' })
      return
    }
    const d = JSON.parse(raw)
    if (!valid(d.id) || !valid(d.token) || (d.secret !== undefined && !valid(d.secret))) throw Error()
    device = d
    patch({ enabled: true, paired: !!d.secret })
    connect()
  } catch {
    if (version === epoch) patch({ status: 'Unavailable or blocked by administrator' })
  }
}
export async function enable() {
  if (device || state.getState().status !== 'Off') return
  device = { id: random(), token: random() }
  enrollment = random()
  setupSecret = random()
  enrollmentUntil = Date.now() + enrollmentLifetime
  patch({ enabled: true, code: enrollment.slice(0, 8), signInNotice: '', status: 'Register this PC' })
  enrollmentTimer = setTimeout(expireEnrollment, enrollmentLifetime)
  connect()
}

// Materialize private links only for the QR renderer. State, clipboard and
// enrollment frames never receive either transient pairing secret.
export function setupQr() {
  if (!enrollment || !setupSecret || Date.now() >= enrollmentUntil) return ''
  return origin + '/#setup=' + enrollment + '.' + setupSecret
}

export function pairQr() {
  if (!device || pairing?.mode !== 'pair' || state.getState().pending || Date.now() >= pairing.expires) return ''
  return origin + '/#pair=' + device.id + '.' + pairing.secret
}

function endEnrollment() {
  clearTimeout(enrollmentTimer)
  enrollment = undefined
  signInAttempt++
}

function expireEnrollment() {
  if (!enrollment) return
  // Registration may have succeeded since the last pending response. Retire
  // the link first, then let the gateway check just the device ID and token.
  // Keep the scanned secret in memory only until this bounded check ends.
  endEnrollment()
  patch({ code: '', checkingRegistration: true, status: 'Checking registration…', signInNotice: 'Sign-in link expired.' })
  enrollmentTimer = setTimeout(registrationFailed, registrationCheckTimeout)
  restartConnection()
}

function registrationFailed() {
  if (!state.getState().checkingRegistration) return
  void disable()
  patch({ signInNotice: 'Sign-in link expired. Enable remote control again for a new link.' })
}

// The browser removes the fragment on redirect. Both actions must start
// with the original enrollment link, never just the visible comparison code.
async function signIn(action: 'open' | 'copy') {
  if (!device || !enrollment || !valid(enrollment)) return
  if (Date.now() >= enrollmentUntil) return expireEnrollment()
  const current = enrollment
  const attempt = ++signInAttempt
  const link = origin + '/#enroll=' + current
  patch({ signInNotice: '' })
  let notice = ''
  try {
    if (action === 'copy') {
      await writeClipboard(link)
      notice = 'Sign-in link copied.'
    } else await openUrl(link)
  } catch {
    // Native errors can contain the complete private URL.
    notice = action === 'copy'
      ? 'Could not copy the sign-in link. Try again or use Sign in to Rudelbruder.'
      : 'Could not open the browser. Use Copy sign-in link instead.'
  }
  if (current !== enrollment || attempt !== signInAttempt) return
  if (Date.now() >= enrollmentUntil) return expireEnrollment()
  patch({ signInNotice: notice })
}

export const login = () => signIn('open')
export const copyLogin = () => signIn('copy')

function clearPairing() {
  if (!pairing) return
  clearTimeout(pairingTimer)
  pairing = undefined
  patch({ pairingMode: undefined })
}

function resetPeer(joining = false) {
  clearPeerCatalogs({ keepSavedChats: !!device?.secret && !state.getState().paused })
  peer++
  approve = undefined
  if (!joining) clearPairing()
  patch({ connected: false, pending: false, verification: '' })
}
export function disconnect() {
  if (enrollment || state.getState().checkingRegistration) return void disable()
  patch({ paused: true, status: 'Paused until resumed or restarted' })
  restartConnection()
}
export function resume() {
  if (!state.getState().paused) return
  patch({ paused: false })
  connect()
}
function restartConnection() {
  epoch++
  resetPeer()
  socket?.close()
  socket = undefined
  if (device) connect()
}
export async function disable() {
  device = undefined
  setupSecret = undefined
  endEnrollment()
  restartConnection()
  patch({
    status: 'Off', enabled: false, paused: false, paired: false, savingPair: false,
    code: '', signInNotice: '', checkingRegistration: false,
  })
  try {
    await save()
  } catch {
    patch({ status: 'Credential removal failed. Revoke this PC on the website.' })
  }
}
export async function revoke() {
  if (!device) return
  if (enrollment || state.getState().checkingRegistration) return disable()
  const unpaired = { id: device.id, token: device.token }
  device = unpaired
  patch({ paired: false, savingPair: false })
  restartConnection()
  try {
    await save(unpaired)
  } catch {
    if (device === unpaired) await disable()
  }
}
function armPairing(secret: string, mode: PairingMode) {
  clearTimeout(pairingTimer)
  const attempt = { secret, expires: Date.now() + pairingLifetime, mode, joined: false }
  pairing = attempt
  pairingTimer = setTimeout(() => {
    if (pairing === attempt) restartConnection()
  }, pairingLifetime)
  patch({ pairingMode: mode })
}
export function pair() {
  const { savingPair, pending, checkingRegistration, paused } = state.getState()
  if (!device || device.secret || enrollment || checkingRegistration || paused) return
  if (pending || savingPair || pairing?.mode === 'pair') return
  // The explicit fallback replaces a scanned setup link. Drop any in-flight
  // handshake before advertising a new code to a different phone.
  if (pairing?.joined) restartConnection()
  armPairing(random(), 'pair')
}
export function confirmPhone(verification: string) {
  if (verification && verification === state.getState().verification) approve?.()
}

function connect() {
  if (!device || state.getState().paused) return
  const d = device
  const version = ++epoch
  const ws = new WebSocket('wss://swarmterm.rudelbruder.de/ws/desktop')
  let handshake: typeof pairing
  socket = ws
  if (!enrollment && !state.getState().checkingRegistration) patch({ status: 'Connecting…' })
  ws.onopen = () => {
    if (version !== epoch) return
    if (enrollment && Date.now() >= enrollmentUntil) return expireEnrollment()
    ws.send(JSON.stringify({ id: d.id, token: d.token, enroll: enrollment }))
  }
  ws.onclose = () => {
    handshake = undefined
    if (version !== epoch) return
    resetPeer()
    if (state.getState().checkingRegistration) return registrationFailed()
    if (enrollment && Date.now() >= enrollmentUntil) {
      expireEnrollment()
      return
    }
    if (!enrollment) patch({ status: 'Offline · retrying' })
    setTimeout(
      () => {
        if (version === epoch) connect()
      },
      enrollment ? 2000 : retry * (0.8 + Math.random() * 0.4),
    )
    retry = Math.min(retry * 2, 60000)
  }
  let nonce = '',
    link: Channel | undefined,
    authenticated = false
  let queue = Promise.resolve(),
    pending = 0
  const active = (session: number) =>
    version === epoch && session === peer && socket === ws && ws.readyState === 1
  let sending = Promise.resolve()
  const send = async (session: number, message: Response) => {
    if (!active(session) || !link) return
    sending = sending.then(async () => {
      if (!active(session) || !link) return
      if (ws.bufferedAmount > 1048576) throw Error('Slow client')
      const frame = await link.seal(message)
      if (active(session)) ws.send(frame)
    })
    return sending
  }
  let requests = new Set<string>()
  let subscription = 0
  function watch(session: number, q: Request) {
    const revision = ++subscription
    const watching = () => active(session) && revision === subscription
    const cursor = {}
    let previous = '',
      previousContent = '',
      lastThread = 0
    async function tick() {
      if (!watching()) return
      try {
        const inventory = await execute({ id: 'inventory', op: 'workspace.list' }, watching)
        const serialized = JSON.stringify(inventory)
        if (serialized !== previous && watching()) {
          previous = serialized
          await send(session, { ...inventory, event: 'workspace.changed' })
        }
        const w = inventory.workspaces?.find((x) => x.id === q.workspaceId)
        const pane = w?.panes.find((x) => x.id === q.paneId)
        const live = q.text === 'live'
        if (
          watching() &&
          w &&
          pane &&
          pane.generation === q.generation &&
          (live ? !w.saved : pane.history) &&
          (live || Date.now() - lastThread >= 3000)
        ) {
          lastThread = Date.now()
          const data = await execute(
            { ...q, id: 'content', op: live ? 'pane.read' : 'thread.get' },
            watching,
            cursor,
          ).catch(() => undefined) // The target may have changed during the read. Keep inventory polling.
          const content = JSON.stringify(data)
          if (
            data &&
            (data.error || data.page || data.output !== undefined) &&
            content !== previousContent &&
            watching()
          ) {
            previousContent = content
            await send(session, {
              ...data,
              generation: pane.generation,
              target: w.id + '/' + pane.id,
              event: live ? 'pane.output.changed' : 'thread.updated',
            })
          }
        }
      } catch {
        if (watching()) restartConnection()
        return
      }
      if (watching()) setTimeout(() => void tick(), 1000)
    }
    void tick()
  }
  async function receive(session: number, frame: string) {
    if (!active(session)) return
    if (!link) {
      const secret = d.secret ?? handshake?.secret
      if (!d.secret && (!handshake || handshake !== pairing || handshake.expires <= Date.now())) throw Error()
      if (!secret || !valid(frame) || !valid(nonce)) throw Error()
      const next = await channel(await importSecret(secret), nonce, frame, true)
      if (active(session)) link = next
      return
    }
    const q = await link.open<Request & { replacement?: string }>(frame)
    if (!active(session)) return
    if (!authenticated) {
      if (q.id !== 'hello' || approve) throw Error()
      if (!d.secret) {
        const p = handshake
        if (!p || p !== pairing || p.expires <= Date.now()) throw Error()
        const replacement = q.replacement
        if (!valid(replacement) || replacement === p.secret) throw Error()
        const verification = p.mode === 'setup' ? await setupNumber(replacement) : replacement.slice(0, 8)
        if (!active(session) || p !== pairing || p.expires <= Date.now()) return
        approve = () => {
          if (!active(session) || p !== pairing || p.expires <= Date.now()) return
          approve = undefined
          handshake = undefined
          clearPairing()
          patch({ savingPair: true, pending: false, verification: '' })
          // The phone stores the replacement only after receiving "paired".
          // Keep the key private to this attempt until its reply is sent.
          void save({ ...d, secret: replacement })
            .then(async () => {
              if (device !== d) return
              if (active(session)) await send(session, { id: 'paired' })
              if (device !== d) return
              if (!active(session)) {
                await save(d)
                return
              }
              d.secret = replacement
              authenticated = true
              patch({ paired: true, connected: true })
            })
            .catch(() => device === d ? disable() : undefined)
            .finally(() => {
              if (device === d) patch({ savingPair: false })
            })
        }
        patch({ pending: true, verification })
        return
      }
      authenticated = true
      patch({ connected: true })
      return send(session, { id: 'ready' })
    }
    if (!q || typeof q.id !== 'string' || q.id.length > 80 || frame.length > 160000) throw Error()
    if (requests.has(q.id) || requests.size >= 5000) throw Error()
    requests.add(q.id)
    if (q.op === 'watch') {
      if (q.account !== undefined || q.accountRevision !== undefined || q.before !== undefined || q.detail !== undefined || q.recentId !== undefined)
        return send(session, { id: q.id, error: 'Invalid watch request.' })
      watch(session, q)
      return send(session, { id: q.id })
    }
    let response: Response
    try {
      response = await execute(q, () => active(session))
    } catch (error) {
      logRefusal(q, error)
      response = { id: q.id, error: reason(error) ?? (isInput(q.op)
        ? deliveryError(error)
        : 'Action unavailable. Refresh and check the pane on your PC.') }
    }
    return send(session, response)
  }
  ws.onmessage = (e) => {
    if (version !== epoch || socket !== ws || ws.readyState !== 1) return
    try {
      const msg = JSON.parse(e.data)
      if (msg.kind === 'revoked') {
        if (state.getState().checkingRegistration) return registrationFailed()
        void disable()
        return
      }
      if (msg.kind === 'online') {
        retry = 1000
        if (enrollment || state.getState().checkingRegistration) {
          endEnrollment()
          if (setupSecret) armPairing(setupSecret, 'setup')
          setupSecret = undefined
          void save(d).catch(() => device === d ? disable() : undefined)
        }
        patch({ status: 'Online', code: '', signInNotice: '', checkingRegistration: false })
      } else if (msg.kind === 'left' || msg.kind === 'joined') {
        if (msg.kind === 'joined' && handshake) return restartConnection()
        resetPeer(msg.kind === 'joined')
        handshake = msg.kind === 'joined' ? pairing : undefined
        if (handshake) handshake.joined = true
        link = undefined
        authenticated = false
        requests = new Set()
        if (msg.kind === 'joined') {
          nonce = random()
          ws.send(nonce)
          const session = peer
          setTimeout(() => {
            if (active(session) && !authenticated) restartConnection()
          }, 60000)
        }
      } else if (msg.kind === 'data') {
        const session = peer
        if (++pending > 8) {
          restartConnection()
          return
        }
        queue = queue
          .then(() => receive(session, msg.value))
          .catch(() => {
            if (active(session)) restartConnection()
          })
          .finally(() => {
            pending--
          })
      }
    } catch {
      restartConnection()
    }
  }
}
