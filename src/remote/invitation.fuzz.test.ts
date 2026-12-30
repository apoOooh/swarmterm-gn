import * as fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, vi } from 'vitest'
import { fuzz, hostileText, memoryStorage } from '../../tests/fuzz'
import { beginPairing, invalidLink, openInvitation, pastedLink, pendingCredentials } from '../../remote/web/invitation'

const storage = memoryStorage()
const origin = 'https://remote.invalid'
beforeAll(() => {
  vi.stubGlobal('sessionStorage', storage)
  vi.stubGlobal('location', { origin })
})
afterAll(() => { vi.unstubAllGlobals() })

const CREDENTIALS = ['enroll', 'setup', 'pair', 'invitationExpires', 'reauth']
const heldCredentials = (): string[] => CREDENTIALS.filter((name) => storage.items.has(name))

const token = fc.stringMatching(/^[0-9a-f]{64}$/)
const kind = fc.constantFrom('enroll', 'setup', 'pair')
const link = fc.tuple(kind, token, token).map(([name, id, secret]) => ({ name, id, secret, hash: `#${name}=${id}${name === 'enroll' ? '' : `.${secret}`}` }))

/** A valid link with one spot after the `#` replaced, cut or extended. `location.hash` always has the `#`. */
const nearlyValid = fc.tuple(link, fc.nat(), fc.nat(3), fc.oneof(fc.constantFrom('', '.', '=', '.setup', '#', 'A', '0', '\n'), hostileText))
  .map(([{ hash }, at, cut, text]) => {
    const start = 1 + (at % hash.length)
    return hash.slice(0, start) + text + hash.slice(start + cut)
  })

function acceptable(hash: string): boolean {
  const match = /^#(?:enroll=[0-9a-f]{64}|(?:setup|pair)=([0-9a-f]{64})\.([0-9a-f]{64}))$/.exec(hash)
  return match !== null && (match[1] === undefined || match[1] !== match[2])
}

describe('invitation links (fuzz)', () => {
  fuzz('a link is accepted only in its exact form, and a refused one leaves nothing behind', fc.property(
    fc.option(link, { nil: undefined }), fc.oneof(link.map((l) => l.hash), nearlyValid, hostileText.map((text) => `#${text}`),
      fc.tuple(kind, token).map(([name, id]) => `#${name}=${id}.${id}`)),
    (earlier, hash) => {
      storage.items.clear()
      if (earlier) openInvitation(earlier.hash)
      const result = openInvitation(hash)
      if (acceptable(hash)) {
        expect(result.invitation).toBeDefined()
        expect(heldCredentials()).toHaveLength(2)
      } else {
        expect(result).toEqual({ problem: invalidLink })
        expect(heldCredentials()).toEqual([])
      }
      if (earlier && !hash.includes(earlier.secret)) expect(JSON.stringify([...storage.items])).not.toContain(earlier.secret)
    },
  ))

  fuzz('a pasted link counts only from the start page of this site', fc.property(link, hostileText, ({ hash }, text) => {
    expect(pastedLink(` ${origin}/${hash}\n`)).toBe(hash)
    const found = pastedLink(text + hash)
    if (found !== undefined) expect(new URL((text + hash).trim()).origin).toBe(origin)
    for (const other of ['http://remote.invalid/', 'https://remote.invalid.example/', 'https://remote.invalid:8443/',
      'https://a@remote.invalid/', `${origin}/x`, `${origin}/?x`, ''])
      expect(pastedLink(other + hash)).toBeUndefined()
  }))

  fuzz('the interface never receives a secret', fc.property(link, ({ name, id, secret, hash }) => {
    storage.items.clear()
    fc.pre(id !== secret)
    const shown = JSON.stringify(openInvitation(hash))
    expect(shown).not.toContain(secret)
    // An enrolment or setup id is a credential too; only its prefix is compared by eye.
    if (name === 'pair') expect(shown).toContain(id)
    else {
      expect(shown).not.toContain(id)
      expect(shown).toContain(id.slice(0, 8))
    }
  }))

  fuzz('a link cannot claim the internal setup marker', fc.property(token, token, (id, secret) => {
    fc.pre(id !== secret)
    storage.items.clear()
    expect(openInvitation(`#pair=${id}.${secret}.setup`)).toEqual({ problem: invalidLink })
    beginPairing(id, secret)
    expect(pendingCredentials(id)).toMatchObject({ kind: 'pair', id, secret, numbered: true })
  }))

  fuzz('stored credentials are checked again before use', fc.property(link, fc.oneof(link.map((l) => l.hash), nearlyValid), ({ name }, hash) => {
    storage.items.clear()
    const value = hash.slice(hash.indexOf('=') + 1)
    storage.setItem(name, value)
    storage.setItem('invitationExpires', String(Date.now() + 60_000))
    const good = acceptable(`#${name}=${value}`) || (name === 'pair' && value.endsWith('.setup') && acceptable(`#pair=${value.slice(0, -6)}`))
    const result = openInvitation('')
    if (good) expect(result.invitation?.kind).toBe(name)
    else expect(result).toEqual({ problem: invalidLink })
    expect(heldCredentials()).toHaveLength(good ? 2 : 0)
  }))

  fuzz('tab storage without a valid expiry is refused and cleared', fc.property(
    fc.dictionary(fc.constantFrom('enroll', 'setup', 'pair'), fc.oneof(hostileText, link.map((l) => l.hash.split('=')[1])), { minKeys: 1 }),
    fc.oneof(hostileText, fc.constantFrom('', '0', '-1', 'Infinity', '1e999', '1.5', 'NaN')),
    (stored, expires) => {
      storage.items.clear()
      for (const [name, value] of Object.entries(stored)) storage.setItem(name, value)
      storage.setItem('invitationExpires', expires)
      // Generated text could spell a time in the future.
      fc.pre(!(Number(expires) > Date.now() && Number.isSafeInteger(Number(expires))))
      expect(openInvitation('')).toEqual({ problem: invalidLink })
      expect(heldCredentials()).toEqual([])
    },
  ))
})
