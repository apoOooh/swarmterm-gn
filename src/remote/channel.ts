// Each side supplies fresh entropy. Never accept a counter out of order or
// reuse a directional key between connections, even if a relay replays a hello.
const enc = new TextEncoder()
const dec = new TextDecoder('utf-8', { fatal: true })
export const random = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('')
export const valid = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export function importSecret(secret: string) {
  if (!valid(secret)) throw Error('Invalid pairing code')
  return crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey'])
}
/** Thrown before a counter is used, so the channel stays usable. */
export class MessageTooLarge extends Error {}
export async function channel(secret: CryptoKey, pc: string, phone: string, desktop: boolean) {
  if (!valid(pc) || !valid(phone) || pc === phone) throw Error('Bad hello')
  const derive = (direction: string) =>
    crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: enc.encode(pc + phone),
        info: enc.encode('swarmterm/1/' + direction),
      },
      secret,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    )
  const up = await derive('phone'),
    down = await derive('desktop')
  let sent = 0,
    received = 0
  function params(n: number) {
    if (n > 0xffffffff) throw Error('Reconnect')
    const iv = new Uint8Array(12)
    new DataView(iv.buffer).setUint32(8, n)
    return { name: 'AES-GCM', iv }
  }
  return {
    async seal(value: unknown) {
      const data = enc.encode(JSON.stringify(value))
      if (data.length > 730000) throw new MessageTooLarge()
      const bytes = new Uint8Array(await crypto.subtle.encrypt(params(sent++), desktop ? down : up, data))
      let raw = ''
      for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192))
      return btoa(raw)
    },
    async open<T>(frame: string): Promise<T> {
      const data = Uint8Array.from(atob(frame), (c) => c.charCodeAt(0))
      const clear = await crypto.subtle.decrypt(params(received++), desktop ? up : down, data)
      return JSON.parse(dec.decode(clear))
    },
  }
}
export type Channel = Awaited<ReturnType<typeof channel>>
