import { Terminal } from '@xterm/headless'
import { expect, test } from 'vitest'
import { readRemoteScreen, visibleLineText } from './terminal-screen'
import { draftRow } from './prompt-draft'
import { holdsPaste, remoteInput } from './remote-input'
import { MIN_AGENT_COLS } from './terminal-size'

const write = (term: Terminal, data: string) => new Promise<void>(resolve => term.write(data, resolve))

test('moving the right edge never exposes hidden text, emphasis or cursor cells', async () => {
  const term = new Terminal({ allowProposedApi: true, cols: 513, rows: 5 })
  try {
    await write(term, '\x1b[?1049h' + 'a'.repeat(513) + '\x1b[2;1He\u0301' +
      '\x1b[2;513H\x1b[2;7mX\x1b[0m\x1b[3;1H文  \x1b[3;513Hx')
    for (let cols = 512; cols >= 2; cols--) {
      term.resize(cols, term.rows)
      const view = readRemoteScreen(term)
      expect(view.cols).toBe(cols)
      expect(view.rows[0]).toBe('a'.repeat(cols))
      expect(view.typed!(0)).toBe(view.rows[0])
      expect(view.rowWidth!(0)).toBe(cols)
      expect(view.rows[1]).toBe('e\u0301')
      expect(view.drawnCursor!(1)).toBeUndefined()
      expect(view.activeTab!(1)).toBeUndefined()
      const buffer = term.buffer.active
      expect(draftRow(buffer.getLine(1)!, buffer.getNullCell(), cols)).toEqual({ text: 'e\u0301', dim: false })
      expect(view.rows[2]).toBe('文' + ' '.repeat(Math.min(2, cols - 2)))
      expect(view.rowWidth!(2)).toBe(2)
    }
    expect(visibleLineText(undefined, term.cols)).toBe('')
  } finally { term.dispose() }
})

test.each(['codex', 'claude-code'])('%s reads redrawn messages through repeated width and height changes', async agent => {
  const term = new Terminal({ allowProposedApi: true, cols: 300, rows: 24 })
  try {
    await write(term, '\x1b[?1049h')
    for (const cols of [93, MIN_AGENT_COLS, 145, 57, 300, 127, 51, 49, 88, 247]) {
      // Draw a wider previous frame and move its right edge inward. Real
      // programs rewrite only the cells covered by their new window.
      term.resize(cols + 27, 24)
      await write(term, '\x1b[2J\x1b[2;' + (cols + 1) + 'Hhidden history')
      term.resize(cols, 9 + cols % 15)
      const rule = '─'.repeat(cols)
      const text = 'Check changes in 東京 and cafe\u0301'
      const prompt = agent === 'codex' ? '› ' : '❯\u00a0'
      await write(term, '\x1b[H' + [rule, prompt + text, rule, '? for shortcuts'].join('\r\n') + '\x1b[2;32H')
      const screen = readRemoteScreen(term)
      expect(screen.rows.length).toBe(term.rows)
      expect(screen.rows[1]).toBe(prompt + text)
      const input = remoteInput(agent, screen, text)
      expect(input.input).toBe('message')
      expect(holdsPaste(input.composer!, text)).toBe(true)
    }
  } finally { term.dispose() }
})
