import { Terminal } from '@xterm/headless'
import { expect, test } from 'vitest'
import { clippedDialog, liveBoundary, readBufferHistory } from './terminal-scrollback'

test('scrollback pages retain their boundary as output arrives, without moving the viewport', async () => {
  const term = new Terminal({ allowProposedApi: true, cols: 44, rows: 10, scrollback: 500 })
  const write = (value: string) => new Promise<void>(resolve => term.write(value, resolve))
  await write(Array.from({ length: 330 }, (_, i) => String(i)).join('\r\n'))
  term.scrollToTop()
  const boundary = liveBoundary(term)!
  expect(liveBoundary(term)).toBe(boundary)
  await write('\r\n330\r\n331')
  expect(liveBoundary(term)).not.toBe(boundary)
  const page = readBufferHistory(term, boundary)!
  expect(page.scrollback.split('\n')).toEqual(Array.from({ length: 200 }, (_, i) => String(120 + i)))
  expect(term.buffer.active.viewportY).toBe(0)
  await write('\r\nnew')
  const older = readBufferHistory(term, page.olderOutput!)!
  expect(older.scrollback.split('\n')).toEqual(Array.from({ length: 120 }, (_, i) => String(i)))
  expect(older.olderOutput).toBeUndefined()
  expect(readBufferHistory(term, page.olderOutput!)).toBeUndefined()
  await write('\x1b[?1049h')
  expect(liveBoundary(term)).toBeUndefined()
  expect(readBufferHistory(term, boundary)).toBeUndefined()
  term.dispose()
})

test('scrollback recognizes one or both Claude dialog page counters', () => {
  for (const footer of ['↑ 115 more lines', '↓ 1 more line', '  ↑ 95 more lines · ↓ 20 more lines']) {
    const rows = ['❯ Discard and exit', footer, 'enter to confirm · esc to cancel', '']
    expect(clippedDialog('claude-code', rows)).toBe(true)
    expect(clippedDialog('codex', rows)).toBe(false)
  }
  expect(clippedDialog('claude-code', ['message says ↑ 115 more lines'])).toBe(false)
})
