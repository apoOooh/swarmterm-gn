import { random, channel, importSecret, valid, type Channel } from '../../src/remote/channel'
import type { Request, Response } from '../../src/remote/protocol'
import { recipients } from './push-subscription'
import { setupNumber } from '../../src/remote/setup'
import {
  clearInvitation, consumeInvitation, discardCredentials, invalidLink, isInvalid, pendingCredentials, setupStopped,
} from './invitation'

export const send = (url: string, body: object, ms = 15000) =>
  fetch('/api/' + url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(ms),
  })

export async function post(url: string, id = '') {
  const r = await send(url, { id })
  if (url === 'enroll' && r.status === 409) throw Error('PC limit reached', { cause: 409 })
  if (!r.ok) throw Error('Request expired or unavailable')
  return r
}

export const storageAdvice =
  'Browser key unavailable. Enable site storage. On your PC, open Settings → Remote control. Revoke this phone, then pair again.'

/** The key may well be there. Only a successful read can tell that it is not. */
export class KeyUnread extends Error {}

/** What to do after `pairing` failed. */
export function keyProblem(error?: unknown) {
  if (error instanceof KeyUnread) return 'Cannot read this browser’s key. Try again. Enable site storage if this stays.'
  return isInvalid(error) ? invalidLink : storageAdvice
}
// A browser can leave storage unanswered after the tab was suspended.
const STORAGE_MS = 5000

function keyStore(id: string, key?: CryptoKey | null) {
  return new Promise<CryptoKey | undefined>((settle, fail) => {
    let late = false
    const timer = window.setTimeout(() => {
      late = true
      fail(new Error('Storage timeout'))
    }, STORAGE_MS)
    const resolve = (value?: CryptoKey) => { clearTimeout(timer); settle(value) }
    const reject = (error: unknown) => { clearTimeout(timer); fail(error) }
    const db = indexedDB.open('remote-v1', 1)
    db.onupgradeneeded = () => db.result.createObjectStore('phones')
    db.onerror = () => reject(db.error)
    db.onblocked = () => {
      db.onsuccess = () => db.result.close()
      reject(new Error('Storage blocked'))
    }
    db.onsuccess = () => {
      const connection = db.result
      if (late) return connection.close()
      try {
        const tx = connection.transaction('phones', key === undefined ? 'readonly' : 'readwrite')
        const store = tx.objectStore('phones')
        const r = key === undefined ? store.get(id) : key ? store.put(key, id) : store.delete(id)
        tx.oncomplete = () => resolve(key ?? r.result)
        tx.onabort = () => reject(tx.error)
      } catch (error) {
        // CryptoKey cloning and storage policy checks can throw synchronously.
        reject(error)
      } finally {
        connection.close()
      }
    }
  })
}
export function pendingPair(id?: string) {
  try {
    return !!pendingCredentials(id)
  } catch {
    // Render only. Authentication still requires a successful storage read.
    return false
  }
}

export function cancelPair(id: string) {
  if (sessionStorage.getItem('pair')?.split('.')[0] === id) discardCredentials()
}

export async function forget(id: string) {
  cancelPair(id)
  await keyStore(id, null)
  localStorage.removeItem('pc')
}

type Pairing = { key: CryptoKey; invite?: { numbered: boolean; expires: number } }

export async function pairing(id: string): Promise<Pairing | undefined> {
  const pair = pendingCredentials()
  if (pair) {
    if (pair.id !== id) return
    const { numbered, expires } = pair
    return { key: await importSecret(pair.secret), invite: { numbered, expires } }
  }
  const key = await keyStore(id).catch(() => { throw new KeyUnread() })
  if (key) return { key }
}
// Identifies this tab to the gateway, which can then replace the tab's own
// dead socket at once. It grants nothing: sign-in and the key still decide.
// A duplicated tab starts with a copy of the ID. The lock shows that the
// original still uses it.
async function claimTab() {
  try {
    const saved = sessionStorage.getItem('tab')
    if (valid(saved) && await holdTab(saved)) return saved
    const id = random()
    sessionStorage.setItem('tab', id)
    void holdTab(id)
    return id
  } catch {
    return undefined
  }
}
function holdTab(id: string) {
  return new Promise<boolean>((resolve) => {
    if (!navigator.locks) return resolve(true)
    // A reloaded page can start before its predecessor has let go.
    navigator.locks.request('tab-' + id, { signal: AbortSignal.timeout(1000) }, () => {
      resolve(true)
      return new Promise(() => {}) // Held until the tab closes.
    }).catch((error) => resolve(error?.name !== 'TimeoutError' && error?.name !== 'AbortError'))
  })
}
const tabId = claimTab()

/**
 * What the view may keep and do next. `resume` reconnects and restores a
 * verified view, `expired` does so after sign-in, `inUse` after a tap.
 * `retry` reconnects without the old view and `stop` needs a new pairing.
 */
export type Recovery = 'stop' | 'retry' | 'resume' | 'expired' | 'inUse'
type Trigger = 'socket' | 'silent' | 'handshake' | 'frame' | 'foreground' | 'network'

const PING = '{"kind":"ping"}'
const IDLE_MS = 8000
const REPLY_MS = 8000
// One large frame can delay the answer on a slow connection.
const large = ['media.read', 'media.thumb', 'agent.tree', 'thread.get', 'tool.get', 'attachment.upload']
const BUSY_REPLY_MS = 20000
const FOREGROUND_MS = 4000
const BUSY_FOREGROUND_MS = 10000
const HANDSHAKE_MS = 20000
const PC_QUIET_MS = 20000
// Without heartbeats an idle PC is silent too. Do not judge it by a short search.
const SILENCE_MS = 20000

export const noAnswer = 'The PC did not answer. Try again.'
const REQUEST_MS = 45000
const reads: Record<string, number> = {
  'notices.check': 10000,
  'tasks.get': 10000,
  'file.search': 10000, 'session.list': 75000, 'agent.tree': REQUEST_MS, 'thread.get': REQUEST_MS, 'tool.get': REQUEST_MS,
  'media.read': 60000, 'media.thumb': 60000, 'command.list': REQUEST_MS, 'account.refresh': REQUEST_MS, watch: REQUEST_MS,
}

// Why this tab lost its last working connection, and how many attempts it
// has made since, for the gateway's connection log.
let lastClose: object | undefined
let attempts = 0

const notTransmitted = 'Not sent. Review the action and try again.'
const quietMessage = 'Not sent. Wait for the PC to respond before trying again.'
const FRAME_INTERVAL = 40 // 25 requests/s leaves room for heartbeats under the gateway's 35/s limit.

type Pending = { sent: boolean; op: string; settle: (r: Response) => void }

export class Client {
  private link?: Channel
  private socket: WebSocket
  private serial = Promise.resolve()
  private lastFrame?: number
  private requests = new Map<string, Pending>()
  private abandoned = new Set<string>()
  private timeout: number
  private beats = false
  private beat?: number
  private heard = Date.now()
  private readyAt = 0
  private quiet = false
  private closed = false
  private showing?: () => void
  private disconnected: (trigger: Trigger, code?: number) => void
  constructor(
    id: string,
    { key, invite }: Pairing,
    private update: (value: Response) => void,
    failed: (message: string, recovery: Recovery) => void,
    take = false,
  ) {
    const ws = (this.socket = new WebSocket('wss://' + location.host + '/ws/browser'))
    attempts++
    const timeout = invite ? Math.min(65000, invite.expires - Date.now()) : HANDSHAKE_MS
    this.timeout = window.setTimeout(() => this.disconnected('handshake'), timeout)
    ws.onopen = async () => {
      const tab = await tabId
      if (!this.closed) ws.send(JSON.stringify({ id, tab, beats: true, ...(take && { take }) }))
    }
    const local = random()
    const replacement = random()
    let ready = false
    ws.onmessage = (e) => {
      this.alive()
      this.serial = this.serial
        .then(async () => {
          if (this.closed) return
          const msg = JSON.parse(e.data)
          if (msg.kind === 'pong') {
            this.setQuiet(msg.quiet > PC_QUIET_MS)
            return
          }
          if (msg.kind === 'joined') {
            // Older gateways would pass a heartbeat on to the PC.
            this.beats = msg.beats === true
            ws.send(local)
            if (this.beats && lastClose) ws.send(JSON.stringify({ kind: 'closed', ...lastClose, attempts }))
            lastClose = undefined
            if (msg.push === true) {
              let revision = 0
              this.showing = () => {
                const visible = document.visibilityState === 'visible'
                const current = ++revision
                const report = (recipients?: string[]) => {
                  if (!this.closed && current === revision && ws.readyState === 1)
                    ws.send(JSON.stringify({ kind: 'visible', visible, recipients }))
                }
                if (!visible || msg.alerts !== 1) report()
                else void recipients().then(report, () => report([]))
              }
              document.addEventListener('visibilitychange', this.showing)
              window.addEventListener('push-changed', this.showing)
              this.showing()
            }
            this.alive()
            return
          }
          if (msg.kind !== 'data') throw Error()
          if (!this.link) {
            this.link = await channel(key, msg.value, local, false)
            const hello = await this.link.seal({ id: 'hello', replacement })
            const note = invite?.numbered ? await setupNumber(replacement) : replacement.slice(0, 8)
            if (this.closed) return
            ws.send(hello)
            if (invite) update({ id: 'verify', note })
            return
          }
          const result = await this.link.open<Response>(msg.value)
          if (this.closed) return
          if (!ready) {
            // A QR must be approved and rotated before inventory can be surfaced.
            if (result.id !== (invite ? 'paired' : 'ready') || (invite && !pendingPair(id)))
              throw Error()
            try {
              // Desktop approval consumes the QR even if importing or storing
              // the replacement key fails. Never offer the spent code again.
              if (invite) {
                consumeInvitation()
                key = await importSecret(replacement)
                if (this.closed) return
                await keyStore(id, key)
                if (this.closed) return
              }
              try {
                localStorage.setItem('pc', id)
                if (localStorage.getItem('pc') !== id) throw new DOMException('Storage unavailable')
                clearInvitation()
              } catch (error) {
                // A saved key works without remembering this PC as the last one.
                if (invite) throw error
              }
              clearTimeout(this.timeout)
              ready = true
              this.readyAt = Date.now()
              attempts = 0
            } catch {
              if (!this.closed) {
                this.close()
                failed(storageAdvice, 'stop')
              }
              return
            }
            update({ id: 'ready' })
            return
          }
          this.setQuiet(false)
          const receive = this.requests.get(result.id)
          if (receive) receive.settle(result)
          else if (!this.abandoned.delete(result.id)) update(result)
        })
        .catch(() => this.disconnected('frame'))
    }
    // On a failed access or channel check, clear the view immediately.
    // Waiting for the WebSocket close handshake can leave controls active.
    this.disconnected = (trigger, code) => {
      if (this.closed) return
      lastClose ??= {
        trigger, code, visible: document.visibilityState === 'visible', online: navigator.onLine,
        quiet_ms: Date.now() - this.heard, ready_s: this.readyAt && Math.round((Date.now() - this.readyAt) / 1000),
      }
      if (!ready && invite?.numbered) {
        try {
          cancelPair(id)
          failed(setupStopped, 'stop')
        } catch {
          failed(storageAdvice, 'stop')
        }
      } else if (!ready && invite && code !== 4005) {
        failed('Pairing interrupted. Get a fresh QR code on the PC to start again.', 'retry')
      } else if (trigger === 'frame') {
        // Never carry a view across a channel that failed verification.
        failed('Could not verify the connection to the PC. Reconnecting…', 'retry')
      } else {
        const [message, recovery] = closures[code ?? 0] ?? ['Connection lost.', 'resume']
        failed(message, recovery)
      }
      this.close()
    }
    ws.onclose = (e) => this.disconnected('socket', e.code)
  }
  /** How long the PC was reachable, to tell a stable connection from a loop. */
  get readyMs() {
    return this.readyAt ? Date.now() - this.readyAt : 0
  }
  private setQuiet(quiet: boolean) {
    if (quiet === this.quiet) return
    this.quiet = quiet
    this.update({ id: quiet ? 'quiet' : 'awake' })
  }
  private alive() {
    this.heard = Date.now()
    if (!this.beats || this.closed) return
    clearTimeout(this.beat)
    this.beat = window.setTimeout(() => this.ping(), IDLE_MS)
  }
  private ping(trigger: Trigger = 'silent') {
    if (!this.beats || this.closed) return
    clearTimeout(this.beat)
    // Save the battery in the background. Returning checks the socket anyway.
    if (document.visibilityState !== 'visible') {
      this.beat = window.setTimeout(() => this.ping(), IDLE_MS)
      return
    }
    const busy = [...this.requests.values()].some(({ op }) => large.includes(op))
    const wait = trigger === 'silent' ? (busy ? BUSY_REPLY_MS : REPLY_MS) : (busy ? BUSY_FOREGROUND_MS : FOREGROUND_MS)
    const due = Date.now() + wait
    this.socket.send(PING)
    this.beat = window.setTimeout(() => {
      // The tab was suspended while waiting. The answer may be queued.
      if (Date.now() - due > 2000) this.ping('foreground')
      else this.disconnected(trigger)
    }, wait)
  }
  /** The app or the network came back. Find a dead socket within seconds. */
  async checkConnection(pc: string, trigger: 'foreground' | 'network' = 'foreground') {
    if (this.closed) return
    if (!this.link) {
      // An attempt from before the interruption can hang until its timeout.
      if (!pendingPair(pc) && Date.now() - this.heard > FOREGROUND_MS) this.disconnected(trigger)
      return
    }
    this.ping(trigger)
    const { status, devices } = await listDevices()
    if (this.closed) return
    if (status === 401 || status === 403) this.disconnected(trigger, 4007)
    else if (devices && !devices.some((d) => d.id === pc && d.online)) this.disconnected(trigger, 4004)
  }
  close() {
    clearTimeout(this.timeout)
    clearTimeout(this.beat)
    this.closed = true
    if (this.showing) {
      document.removeEventListener('visibilitychange', this.showing)
      window.removeEventListener('push-changed', this.showing)
    }
    this.socket.close()
    // An empty reply ID tells interrupted tool reads to retry after reconnect.
    for (const { settle, sent } of this.requests.values()) {
      settle(sent ? { id: '', error: unknownDelivery, delivery: 'unknown' }
        : { id: '', error: notTransmitted, delivery: 'unsent' })
    }
  }
  request(payload: Omit<Request, 'id'>, onSent?: () => void): Promise<Response> {
    const id = random()
    const { op } = payload
    const read = Object.hasOwn(reads, op) || ['pane.read', 'workspace.list', 'pane.list', 'agent.status',
      'workspace.get', 'pane.get', 'session.get'].includes(op)
    return new Promise((resolve) => {
      if (this.closed || !this.link || (this.quiet && !read)) {
        resolve({ id, error: this.quiet ? quietMessage : 'Offline', delivery: 'unsent' })
        return
      }
      const asked = Date.now()
      const duration = reads[op] ?? REQUEST_MS
      const expire = () => {
        if (pending.sent) this.abandoned.add(id)
        pending.settle(!pending.sent ? { id, error: read ? noAnswer : notTransmitted, delivery: 'unsent' }
          : read ? { id, error: noAnswer } : { id, error: unknownDelivery, delivery: 'unknown' })
      }
      const timer = window.setTimeout(() => {
        expire()
        if (!this.beats && this.heard < asked && Date.now() - this.heard >= SILENCE_MS) this.disconnected('silent')
        else this.ping()
      }, duration)
      const pending: Pending = {
        op, sent: false,
        settle: r => {
          clearTimeout(timer)
          this.requests.delete(id)
          resolve(r)
        },
      }
      const valid = () => {
        if (this.closed || this.requests.get(id) !== pending) return false
        if (Date.now() >= asked + duration) expire()
        else if (!read && this.quiet) pending.settle({ id, error: quietMessage, delivery: 'unsent' })
        else return true
        return false
      }
      this.requests.set(id, pending)
      this.serial = this.serial.then(async () => {
        if (!valid()) return
        const delay = (this.lastFrame ?? -Infinity) + FRAME_INTERVAL - performance.now()
        if (delay > 0) await new Promise(resolve => window.setTimeout(resolve, Math.ceil(delay)))
        if (!valid()) return
        const frame = await this.link!.seal({ ...payload, id })
        // Sealing consumes a sequence number. Never skip one on a live channel.
        if (!valid() || this.socket.readyState !== 1) return this.disconnected('socket')
        this.socket.send(frame)
        pending.sent = true
        this.lastFrame = performance.now()
        onSent?.()
      }).catch(() => this.disconnected('frame'))
    })
  }
}

export const unknownDelivery = 'Delivery unknown. Check the conversation before retrying.'
export const sessionExpired = 'Session expired. Sign in again to continue where you left off.'
export const pcReconnected = 'The PC reconnected. Restoring the view…'
export const pcOffline = 'PC offline. Reconnecting when it is back.'
const closures: Record<number, [string, Recovery]> = {
  4001: [pcReconnected, 'resume'],
  4004: [pcOffline, 'resume'],
  4005: ['This PC is in use in another tab or on another phone.', 'inUse'],
  4006: ['This PC was opened in another tab or on another phone.', 'inUse'],
  4007: [sessionExpired, 'expired'],
}

export type Device = { id: string; online: boolean; seen: number }

/** The request can hang after a network switch, so it always has a deadline. */
export async function listDevices(signal?: AbortSignal): Promise<{ status?: number; devices?: Device[]; idleExpired?: boolean }> {
  const stop = new AbortController()
  const abort = () => stop.abort()
  signal?.addEventListener('abort', abort, { once: true })
  const timer = window.setTimeout(abort, 6000)
  try {
    const response = await fetch('/api/devices', { cache: 'no-store', signal: stop.signal })
    const rows = response.ok ? await response.json() : undefined
    return { status: response.status, devices: Array.isArray(rows) ? rows : undefined,
      idleExpired: response.status === 401 && response.headers.get('X-Swarmterm-Session') === 'idle' }
  } catch {
    return {}
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}
