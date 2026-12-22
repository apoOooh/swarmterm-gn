import { Terminal } from '@xterm/headless'
import { expect, test } from 'vitest'
import { readBufferHistory } from './terminal-scrollback'

test('scrollback pages retain their boundary as output arrives, without moving the viewport', async () => {
  const term = new Terminal({ allowProposedApi: true, cols: 44, rows: 10, scrollback: 500 })
  const write = (value: string) => new Promise<void>(resolve => term.write(value, resolve))
  await write(Array.from({ length: 330 }, (_, i) => String(i)).join('\r\n'))
  term.scrollToTop()
  const page = readBufferHistory(term, 0)!
  expect(page.scrollback.split('\n')).toEqual(Array.from({ length: 200 }, (_, i) => String(120 + i)))
  expect(term.buffer.active.viewportY).toBe(0)
  await write('\r\nnew')
  const older = readBufferHistory(term, page.olderOutput!)!
  expect(older.scrollback.split('\n')).toEqual(Array.from({ length: 120 }, (_, i) => String(i)))
  expect(older.olderOutput).toBeUndefined()
  expect(readBufferHistory(term, page.olderOutput!)).toBeUndefined()
  await write('\x1b[?1049h')
  expect(readBufferHistory(term, 0)).toEqual({ scrollback: '' })
  term.dispose()
})
