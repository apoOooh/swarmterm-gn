import * as fc from 'fast-check'
import { describe, expect } from 'vitest'
import { fuzz, hostileText } from '../../tests/fuzz'
import { parseDiff, type DiffLine } from './git-diff'

// File content that looks like diff syntax once git puts its marker in front.
const content = fc.oneof(
  fc.constantFrom('', '-- a comment', '++ x', '- item', '+1', '@@ -1 +1 @@', 'diff --git a/x b/x', 'index 1..2', '\\ No newline at end of file', '--- a/x', '+++ b/x'),
  hostileText.map((text) => text.replaceAll('\n', ' ')),
)
const change = fc.record({ type: fc.constantFrom('added' as const, 'removed' as const, 'context' as const), content, noNewline: fc.boolean() })
const hunk = fc.record({
  oldStart: fc.nat(100_000), newStart: fc.nat(100_000), counts: fc.boolean(),
  title: fc.constantFrom('', ' fn main() {', ' @@'), changes: fc.array(change, { minLength: 1, maxLength: 12 }),
})
const files = fc.array(fc.array(hunk, { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 3 })

const MARKER = { added: '+', removed: '-', context: ' ' }

describe('parseDiff (fuzz)', () => {
  fuzz('shows every line of a git diff with its content and line numbers', fc.property(files, (diff) => {
    const raw: string[] = []
    const expected: DiffLine[] = []
    for (const hunks of diff) {
      raw.push('diff --git a/f.sql b/f.sql', 'index 0a1b2c3..4d5e6f7 100644', '--- a/f.sql', '+++ b/f.sql')
      for (const { oldStart, newStart, counts, title, changes } of hunks) {
        const size = (skip: DiffLine['type']): string => counts ? `,${changes.filter((c) => c.type !== skip).length}` : ''
        const header = `@@ -${oldStart}${size('added')} +${newStart}${size('removed')} @@${title}`
        raw.push(header)
        expected.push({ type: 'hunk', content: header })
        let oldLineNo = oldStart, newLineNo = newStart
        for (const { type, content, noNewline } of changes) {
          raw.push(MARKER[type] + content)
          expected.push({
            type, content,
            ...(type !== 'added' && { oldLineNo: oldLineNo++ }),
            ...(type !== 'removed' && { newLineNo: newLineNo++ }),
          })
          if (noNewline) raw.push('\\ No newline at end of file')
        }
      }
    }
    expect(parseDiff(`${raw.join('\n')}\n`)).toEqual(expected)
  }))

  fuzz('accepts any text without inventing lines', fc.property(fc.array(fc.oneof(content, hostileText), { maxLength: 20 }), (lines) => {
    const raw = lines.join('\n')
    const rest = raw.split('\n')
    // Every parsed line belongs to an input line of its own, in the same order.
    for (const { content } of parseDiff(raw)) {
      const at = rest.findIndex((line) => line === content || line.slice(1) === content)
      expect(at).toBeGreaterThanOrEqual(0)
      rest.splice(0, at + 1)
    }
  }))
})
