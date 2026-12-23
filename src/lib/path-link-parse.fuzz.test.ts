import * as fc from 'fast-check'
import { describe, expect } from 'vitest'
import { fuzz, hostileText } from '../../tests/fuzz'
import {
  detectPathCandidates, listingDirAbove, listingEntry, MAX_CANDIDATE_LENGTH, MAX_LINE_LENGTH, MAX_LINKS_PER_LINE,
  parsePathSuffix, relativeBases,
} from './path-link-parse'

const name = fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9_.@+-]{0,12}[A-Za-z0-9_]$/)
const path = fc.tuple(fc.constantFrom('', './', '../', '/', 'C:\\', 'd:/'), fc.constantFrom('/', '\\'), fc.array(name, { minLength: 2, maxLength: 6 }))
  .map(([root, separator, names]) => root + names.join(separator))
const position = fc.integer({ min: 1, max: 99_999 })
const word = fc.constantFrom('at', 'error:', 'in', '-', '|', '→', '42')

/** Lines made of paths, URLs, stack-trace pieces and noise. */
const line = fc.array(fc.oneof(
  path, hostileText, word,
  path.map((p) => `https://example.com/${p}`),
  fc.tuple(path, fc.constantFrom(':', ':1', ':1:', ':1:2', '(3)', '(3,4)', '",', '...', ')')).map((p) => p.join('')),
  fc.tuple(fc.constantFrom('/', '\\', 'a/', ':', '(', '1:'), fc.integer({ min: 1, max: 1200 })).map(([text, n]) => text.repeat(n)),
), { maxLength: 20 }).map((parts) => parts.join(' '))

describe('terminal path links (fuzz)', () => {
  fuzz('candidates are bounded, ordered slices of the line that hold a separator', fc.property(line, (text) => {
    const found = detectPathCandidates(text)
    expect(found.length).toBeLessThanOrEqual(text.length > MAX_LINE_LENGTH ? 0 : MAX_LINKS_PER_LINE)
    let from = 0
    for (const { text: candidate, start, end } of found) {
      expect(start).toBeGreaterThanOrEqual(from)
      expect(text.slice(start, end)).toBe(candidate)
      expect(candidate.length).toBeLessThanOrEqual(MAX_CANDIDATE_LENGTH)
      expect(candidate).toMatch(/^\S*[\\/]\S*$/)
      from = end
    }
  }))

  fuzz('finds a printed path and its position', fc.property(
    fc.array(word, { maxLength: 4 }), path, fc.constantFrom('', ':L', ':L:C', '(L)', '(L,C)'), position, position, fc.constantFrom('', ' ', '.', ',', ' failed'),
    (before, target, form, atLine, atCol, after) => {
      // A bare `(L)` before punctuation keeps it: the trim spares only a closing suffix.
      fc.pre(!(form.startsWith('(') && /^[.,]/.test(after)))
      const text = [...before, ''].join(' ') + target + form.replace('L', String(atLine)).replace('C', String(atCol)) + after
      const found = detectPathCandidates(text)
      expect(found).toHaveLength(1)
      expect(parsePathSuffix(found[0].text)).toEqual({
        path: target, ...(form.includes('L') && { line: atLine }), ...(form.includes('C') && { col: atCol }),
      })
    },
  ))

  fuzz('leaves URLs to the web link handler', fc.property(fc.constantFrom('http', 'https', 'file', 'vscode'), path, (scheme, target) => {
    expect(detectPathCandidates(`see ${scheme}://host/${target}`)).toEqual([])
  }))

  fuzz('reads the name column of a listing row, spaces included', fc.property(
    fc.boolean(), fc.array(name, { minLength: 1, maxLength: 4 }), fc.nat(), fc.constantFrom('', '   '),
    (dir, names, size, padding) => {
      const entry = names.join(' ')
      // A folder whose name starts with a number and a space reads as a size.
      fc.pre(!dir || !/^\d+ /.test(entry))
      const row = `${dir ? 'd-----' : '-a----'}        10.10.2026     22:25  ${dir ? '             ' : String(size).padStart(13)} ${entry}${padding}`
      const start = row.length - padding.length - entry.length
      expect(listingEntry(row)).toEqual({ text: entry, start, end: start + entry.length, dir })
    },
  ))

  fuzz('base folders are absolute, unique, limited and never an excluded one', fc.property(
    fc.array(line, { maxLength: 6 }), fc.array(path, { maxLength: 3 }), fc.integer({ min: 1, max: 5 }),
    (lines, exclude, maxSources) => {
      const key = (p: string): string => p.toLowerCase().replaceAll('/', '\\').replace(/\\+$/, '')
      const bases = relativeBases(lines[0] ?? '', lines.slice(1), { exclude, maxSources })
      expect(bases.length).toBeLessThanOrEqual(2 * maxSources)
      for (const base of bases) expect(base).toMatch(/^[A-Za-z]:[\\/]/)
      expect(new Set(bases.map(key)).size).toBe(bases.length)
      expect(bases.filter((base) => exclude.some((p) => key(p) === key(base)))).toEqual([])
    },
  ))

  fuzz('any text is accepted by the suffix and listing parsers', fc.property(line, (text) => {
    expect(text).toContain(parsePathSuffix(text).path)
    const entry = listingEntry(text)
    if (entry) expect(text.slice(entry.start, entry.end)).toBe(entry.text)
    const folder = listingDirAbove([text])
    if (folder !== null) expect(text).toContain(folder)
  }))
})
