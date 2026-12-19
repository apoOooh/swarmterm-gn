import { random, channel, importSecret, valid, type Channel } from '../../src/remote/channel'
import type { Request, Response } from '../../src/remote/protocol'

export async function post(url: string, id = '') {
  const r = await fetch('/api/' + url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }),
  })
  if (!r.ok) throw Error('Request expired or unavailable')
}

function keyStore(id: string, key?: CryptoKey | null) {
  return new Promise<CryptoKey | undefined>((resolve, reject) => {
    const db = indexedDB.open('remote-v1', 1)
    db.onupgradeneeded = () => db.result.createObjectStore('phones')
    db.onerror = () => reject(db.error)
    db.onsuccess = () => {
      const tx = db.result.transaction('phones', key === undefined ? 'readonly' : 'readwrite')
      const store = tx.objectStore('phones')
      const r = key === undefined ? store.get(id) : key ? store.put(key, id) : store.delete(id)
      tx.oncomplete = () => {
        db.result.close()
        resolve(key ?? r.result)
      }
      tx.onabort = () => reject(tx.error)
    }
  })
}
export function pendingPair(id: string) {
  return sessionStorage.getItem('pair')?.split('.')[0] === id
}

export function cancelPair(id: string) {
  if (pendingPair(id)) sessionStorage.removeItem('pair')
}

export async function forget(id: string) {
  cancelPair(id)
  await keyStore(id, null)
  localStorage.removeItem('pc')
}

export async function pairing(id: string) {
  const [target, secret] = sessionStorage.getItem('pair')?.split('.') ?? []
  if (target === id && valid(secret)) return importSecret(secret)
  return keyStore(id)
}
export class Client {
  private link?: Channel
  private socket: WebSocket
  private serial = Promise.resolve()
  private requests = new Map<string, (r: Response) => void>()
  private timeout: number
  private closed = false
  constructor(
    id: string,
    key: CryptoKey,
    update: (value: Response) => void,
    failed: (message: string) => void,
  ) {
    const ws = (this.socket = new WebSocket('wss://' + location.host + '/ws/browser'))
    this.timeout = window.setTimeout(() => ws.close(), 65000)
    ws.onopen = () => ws.send(JSON.stringify({ id }))
    const local = random()
    const replacement = random()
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
            ws.send(await this.link.seal({ id: 'hello', replacement }))
            update({ id: 'verify', note: replacement.slice(0, 8) })
            return
          }
          const result = await this.link.open<Response>(msg.value)
          if (this.closed) return
          if (result.id === 'paired') {
            result.id = 'ready'
            key = await importSecret(replacement)
          }
          if (result.id === 'ready') {
            clearTimeout(this.timeout)
            await keyStore(id, key)
            cancelPair(id)
            localStorage.setItem('pc', id)
          }
          if (this.closed) return
          const receive = this.requests.get(result.id)
          if (receive) {
            this.requests.delete(result.id)
            receive(result)
          } else update(result)
        })
        .catch(() => ws.close())
    }
    ws.onclose = (e) => {
      clearTimeout(this.timeout)
      if (!this.closed)
        failed(
          e.code === 4004 ? 'PC offline or already in use' : 'Disconnected. Check pairing or sign in again.',
        )
      this.close()
    }
  }
  close() {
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
        .catch(() => this.socket.close())
      window.setTimeout(() => {
        if (this.requests.has(id)) this.socket.close()
      }, 20000)
    })
  }
}

export type Device = { id: string; online: boolean; seen: number }
