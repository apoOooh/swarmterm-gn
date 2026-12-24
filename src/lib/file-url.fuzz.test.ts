import * as fc from 'fast-check'
import { describe, expect } from 'vitest'
import { fuzz, hostileText } from '../../tests/fuzz'
import { parseFileUrl } from './file-url'
import { classifyOscLink } from './terminal-link-actions'

/** One path segment of any printable text; `.` and `..` are URL syntax. */
const segment = fc.string({ unit: 'grapheme', minLength: 1, maxLength: 12 })
  .filter((s) => !/[/\\]/.test(s) && s !== '.' && s !== '..')
const toUrlPath = (path: string): string => path.split('/').map(encodeURIComponent).join('/')

describe('file links (fuzz)', () => {
  fuzz('an escaped path comes back unchanged', fc.property(
    fc.constantFrom('', 'localhost', 'my-pc'), fc.option(fc.constantFrom('C:', 'd:'), { nil: undefined }), fc.array(segment, { minLength: 1, maxLength: 5 }),
    (host, drive, segments) => {
      const path = `/${segments.join('/')}`
      // A posix path that starts like a drive would be read as one.
      fc.pre(drive !== undefined || !/^\/[A-Za-z]:/.test(path))
      expect(parseFileUrl(`file://${host}${drive ? `/${drive}` : ''}${toUrlPath(path)}`)).toBe(`${drive ?? ''}${path}`)
    },
  ))

  fuzz('only http(s) and file targets are ever followed', fc.property(
    fc.oneof(
      hostileText,
      fc.tuple(
        fc.constantFrom('javascript:', 'data:', 'vscode://', 'ms-settings:', 'ftp://', 'http:', 'https://', 'HTTPS://', 'file:', 'FILE:///', 'file://C:/', ' file:///', 'fi\nle:///'),
        hostileText,
      ).map((p) => p.join('')),
    ),
    (target) => {
      const link = classifyOscLink(target)
      if (link?.kind === 'url') {
        expect(link.target).toBe(target)
        expect(target).toMatch(/^https?:\/\//i)
      }
      if (link?.kind === 'path') expect(new URL(target).protocol).toBe('file:')
      if (/^(?:javascript|data|vscode|ms-settings|ftp):/.test(target)) expect(link).toBeNull()
    },
  ))
})
