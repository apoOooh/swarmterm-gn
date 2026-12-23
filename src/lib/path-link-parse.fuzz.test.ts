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

/** Few enough that lines and exclusions name the same folders, in different spellings. */
const folder = fc.constantFrom('C:\\lab', 'c:/lab', 'C:\\lab\\', 'C:\\lab\\out', 'D:\\lab\\out\\a.png', '/d/lab/out', '/c/lab', 'D:\\')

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
    fc.boolean(), fc.array(fc.oneof(name, fc.constant('2026')), { minLength: 1, maxLength: 4 }), fc.nat(), fc.constantFrom('', '   '),
    (dir, names, size, padding) => {
      const entry = names.join(' ')
      const row = `${dir ? 'd-----' : '-a----'}        10.10.2026     22:25  ${dir ? '             ' : String(size).padStart(13)} ${entry}${padding}`
      const start = row.length - padding.length - entry.length
      expect(listingEntry(row)).toEqual({ text: entry, start, end: start + entry.length, dir })
    },
  ))

  fuzz('base folders are absolute, unique, limited and never an excluded one', fc.property(
    fc.array(fc.oneof(line, fc.array(folder, { maxLength: 3 }).map((found) => found.join(' '))), { maxLength: 6 }), fc.array(folder, { maxLength: 3 }), fc.integer({ min: 1, max: 5 }),
    (lines, exclude, maxSources) => {
      const key = (p: string): string => p.toLowerCase().replaceAll('/', '\\').replace(/\\+$/, '')
      const bases = relativeBases(lines[0] ?? '', lines.slice(1), { exclude, maxSources })
      expect(bases.length).toBeLessThanOrEqual(2 * maxSources)
      for (const base of bases) expect(base).toMatch(/^[A-Za-z]:[\\/]/)
      expect(new Set(bases.map(key)).size).toBe(bases.length)
      expect(bases.filter((base) => exclude.some((p) => key(p) === key(base)))).toEqual([])
    },
  ))

  fuzz('a listing takes the nearest header, but none from before the last prompt', fc.property(
    fc.array(fc.oneof(
      fc.tuple(fc.constantFrom('Directory', 'Verzeichnis'), fc.constantFrom(': ', ':  ', ' : '), folder).map(([word, gap, dir]) => ({ text: `    ${word}${gap}${dir}  `, dir })),
      folder.map((dir) => ({ text: `PS ${dir}> dir`, dir: null })),
      fc.oneof(line, name.map((n) => `-a----  10.10.2026  22:25  437 ${n}`)).filter((text) => !/^(?:PS |\s*D)/.test(text)).map((text) => ({ text, dir: undefined })),
    ), { maxLength: 12 }),
    (lines) => {
      const nearest = lines.find(({ dir }) => dir !== undefined)
      expect(listingDirAbove(lines.map(({ text }) => text))).toBe(nearest?.dir ?? null)
    },
  ))

  fuzz('any text is accepted by the suffix and listing parsers', fc.property(
    fc.oneof(line, line.map((text) => `-a----  10.10.2026  22:25  437 ${text}`), line.map((text) => `d-----  10.10.2026  22:25  ${text}`)),
    (text) => {
      expect(text).toContain(parsePathSuffix(text).path)
      const entry = listingEntry(text)
      if (entry) expect(text.slice(entry.start, entry.end)).toBe(entry.text)
    },
  ))
})
