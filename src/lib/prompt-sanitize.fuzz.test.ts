import * as fc from 'fast-check'
import { describe, expect } from 'vitest'
import { fuzz, hostileText } from '../../tests/fuzz'
import { sanitizePromptText } from './prompt-sanitize'

const isControl = (unit: number): boolean => unit < 0x20 || (unit >= 0x7f && unit <= 0x9f)
const KEPT = ['\t', '\n', '\r']

describe('sanitizePromptText (fuzz)', () => {
  fuzz('leaves no control character but tab, LF and CR', fc.property(hostileText, (text) => {
    const left = sanitizePromptText(text).split('').filter((c) => isControl(c.charCodeAt(0)) && !KEPT.includes(c))
    expect(left).toEqual([])
  }))

  fuzz('is idempotent', fc.property(hostileText, (text) => {
    const once = sanitizePromptText(text)
    expect(sanitizePromptText(once)).toBe(once)
  }))

  fuzz('keeps everything else, in order, and spells ESC out', fc.property(hostileText, (text) => {
    const expected = text.split('').map((c) => {
      if (c === '\x1b') return '<ESC>'
      return isControl(c.charCodeAt(0)) && !KEPT.includes(c) ? '' : c
    }).join('')
    expect(sanitizePromptText(text)).toBe(expected)
  }))
})
