import * as fc from 'fast-check'
import { describe, expect } from 'vitest'
import { fuzz, hostileText, toBase64, unicodeText } from '../../tests/fuzz'
import { OSC52_MAX_BASE64_LENGTH, OSC52_MAX_BYTES, parseOsc52 } from './osc52'

const selection = fc.constantFrom('', 'c', 'p', 's', 'cp', '0', '7')
const whitespace = fc.constantFrom('', '\n', '\r\n', ' ', '\t')
const encode = (text: string): Uint8Array => new TextEncoder().encode(text)

/** Base64 as line-wrapping encoders print it: `gap` after every `every` characters. */
const wrap = (payload: string, gap: string, every: number): string =>
  (payload.match(new RegExp(`.{1,${every}}`, 'g')) ?? []).join(gap)

describe('parseOsc52 (fuzz)', () => {
  fuzz('copies any text exactly, however the base64 is wrapped', fc.property(
    selection, fc.tuple(fc.constantFrom('', '\ufeff'), unicodeText).map((p) => p.join('')), whitespace, fc.integer({ min: 1, max: 76 }),
    (pc, text, gap, every) => {
      const result = parseOsc52(`${pc};${wrap(toBase64(encode(text)), gap, every)}`)
      expect(result).toEqual(text === '' ? { kind: 'ignore', reason: 'empty' } : { kind: 'write', text })
    },
  ))

  // Short arrays, or almost no random bytes would be valid UTF-8.
  fuzz('writes raw bytes only when they are complete, valid UTF-8', fc.property(
    fc.oneof(
      fc.uint8Array({ minLength: 1, maxLength: 6 }),
      // A yank that was cut off somewhere, possibly inside a character.
      fc.tuple(fc.string({ unit: 'binary', minLength: 1 }), fc.nat()).map(([text, cut]) => {
        const bytes = encode(text)
        return bytes.slice(0, 1 + (cut % bytes.length))
      }),
    ),
    (bytes) => {
      const lenient = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
      const valid = toBase64(encode(lenient)) === toBase64(bytes)
      expect(parseOsc52(`c;${toBase64(bytes)}`)).toEqual(
        valid ? { kind: 'write', text: lenient } : { kind: 'ignore', reason: 'bad-utf8' },
      )
    },
  ))

  fuzz('never answers a read request', fc.property(selection, whitespace, hostileText, (pc, gap, rest) => {
    expect(parseOsc52(`${pc};${gap}?${rest}`)).toEqual({ kind: 'ignore', reason: 'read-request' })
  }))

  fuzz('never throws and never clears the clipboard', fc.property(
    fc.oneof(
      hostileText,
      fc.constantFrom('c;', 'c; \r\n', 'c;=', 'c;77u/', 'c;77u/77u/'),
      hostileText.map((text) => `c;${text}`),
      fc.tuple(fc.base64String(), fc.constantFrom('=', '==', '===', 'A', '?', ';', '-', '\0')).map(([data, tail]) => `c;${data}${tail}`),
    ),
    (data) => {
      const result = parseOsc52(data)
      if (result.kind === 'write') expect(result.text).not.toBe('')
    },
  ))

  fuzz('refuses exactly the payloads over the size limit', fc.property(fc.integer({ min: -3, max: 3 }), whitespace, (quanta, gap) => {
    const payload = 'QUFB'.repeat(OSC52_MAX_BASE64_LENGTH / 4 + quanta)
    const result = parseOsc52(`c;${gap}${payload}`)
    if (quanta > 0) expect(result).toEqual({ kind: 'ignore', reason: 'too-large' })
    else {
      expect(result.kind).toBe('write')
      // The cap counts base64, so the last quantum may add up to 2 bytes.
      if (result.kind === 'write') expect(result.text.length).toBeLessThanOrEqual(OSC52_MAX_BYTES + 2)
    }
  }), 20)
})
