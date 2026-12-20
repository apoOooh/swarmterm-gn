import { random, channel, importSecret, type Channel } from '../../src/remote/channel'
import type { Request, Response } from '../../src/remote/protocol'
import { setupNumber } from '../../src/remote/setup'
import { clearInvitation, consumeInvitation, discardCredentials, pendingCredentials, setupStopped } from './invitation'

export async function post(url: string, id = '') {
  const r = await fetch('/api/' + url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }),
  })
  if (!r.ok) throw Error('Request expired or unavailable')
  return r
}

export const storageAdvice =
  'Browser key unavailable. Enable site storage, revoke this phone on the PC and pair again.'

function keyStore(id: string, key?: CryptoKey | null) {
  return new Promise<CryptoKey | undefined>((resolve, reject) => {
    const db = indexedDB.open('remote-v1', 1)
    db.onupgradeneeded = () => db.result.createObjectStore('phones')
    db.onerror = () => reject(db.error)
    db.onblocked = () => {
      db.onsuccess = () => db.result.close()
      reject(new Error('Storage blocked'))
    }
    db.onsuccess = () => {
      const connection = db.result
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
  const key = await keyStore(id)
  if (key) return { key }
}
export class Client {
  private link?: Channel
  private socket: WebSocket
  private serial = Promise.resolve()
  private requests = new Map<string, (r: Response) => void>()
  private timeout: number
  private closed = false
  private disconnected: (code?: number) => void
  constructor(
    id: string,
    { key, invite }: Pairing,
    update: (value: Response) => void,
    failed: (message: string, recovery: 'stop' | 'retry' | 'resume') => void,
  ) {
    const ws = (this.socket = new WebSocket('wss://' + location.host + '/ws/browser'))
    const timeout = invite ? Math.min(65000, invite.expires - Date.now()) : 65000
    this.timeout = window.setTimeout(() => ws.close(), timeout)
    ws.onopen = () => ws.send(JSON.stringify({ id }))
    const local = random()
    const replacement = random()
    let ready = false
    ws.onmessage = (e) => {
      this.serial = this.serial
        .then(async () => {
          if (this.closed) return
          const msg = JSON.parse(e.data)
          if (msg.kind === 'joined') {
            ws.send(local)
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
              if (result.id === 'paired') {
                consumeInvitation()
                key = await importSecret(replacement)
              }
              if (this.closed) return
              await keyStore(id, key)
              if (this.closed) return
              localStorage.setItem('pc', id)
              if (localStorage.getItem('pc') !== id) throw new DOMException('Storage unavailable')
              clearInvitation()
              clearTimeout(this.timeout)
              ready = true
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
          const receive = this.requests.get(result.id)
          if (receive) {
            this.requests.delete(result.id)
            receive(result)
          } else update(result)
        })
        .catch(() => this.disconnected())
    }
    // On a failed access or channel check, clear the view immediately.
    // Waiting for the WebSocket close handshake can leave controls active.
    this.disconnected = (code) => {
      if (this.closed) return
      if (!ready && invite?.numbered) {
        try {
          cancelPair(id)
          failed(setupStopped, 'stop')
        } catch {
          failed(storageAdvice, 'stop')
        }
      } else {
        failed(
          code === 4004 ? 'PC offline or already in use' : 'Disconnected. Check pairing or sign in again.',
          // A normal transport interruption can restore a verified view.
          // Peer departures (4001), access errors and bad frames cannot.
          ready && code !== undefined && [1000, 1001, 1005, 1006].includes(code) ? 'resume' : 'retry',
        )
      }
      this.close()
    }
    ws.onclose = (e) => this.disconnected(e.code)
  }
  async checkConnection(pc: string) {
    if (this.closed || !this.link) return
    const response = await fetch('/api/devices', { cache: 'no-store' }).catch(() => undefined)
    const devices: Device[] | undefined = response?.ok ? await response.json().catch(() => undefined) : undefined
    if (this.closed) return
    if (response?.status === 401 || response?.status === 403 ||
      (Array.isArray(devices) && !devices.some((d) => d.id === pc && d.online))) {
      this.disconnected()
    }
  }
  close() {
    clearTimeout(this.timeout)
    this.closed = true
    this.socket.close()
    for (const resolve of this.requests.values())
      resolve({ id: '', error: 'Delivery unknown. Check the conversation before retrying.' })
    this.requests.clear()
  }
  request(payload: Omit<Request, 'id'>): Promise<Response> {
    const id = random()
    return new Promise((resolve) => {
      if (this.closed || !this.link) {
        resolve({ id, error: 'Offline' })
        return
      }
      this.requests.set(id, resolve)
      this.serial = this.serial
        .then(async () => this.socket.send(await this.link!.seal({ ...payload, id })))
        .catch(() => this.disconnected())
      window.setTimeout(() => {
        if (this.requests.has(id)) this.socket.close()
      }, 20000)
    })
  }
}

export type Device = { id: string; online: boolean; seen: number }
