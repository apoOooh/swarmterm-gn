import type { IBufferCell, IBufferLine, Terminal } from '@xterm/headless'
import { draftRow, rowWidth } from './prompt-draft'
import type { RemoteScreen } from './remote-input'

/** When reflow is disabled (including the alternate screen), xterm can
 * retain cells beyond the right edge after a resize. Its trimRight checks
 * the entire stored line, so trim empty cells inside the visible range
 * ourselves on those rows. Keep literal spaces and translate by column. */
export function visibleLineText(line: IBufferLine | undefined, cols: number): string {
  if (!line) return ''
  if (line.length <= cols) return line.translateToString(true)
  let end = cols
  let cell: IBufferCell | undefined
  while (end > 0) {
    cell = line.getCell(end - 1, cell)
    if (cell?.getChars()) break
    end--
  }
  return line.translateToString(false, 0, end)
}

// A scrolled viewport must never make an old, empty composer look live.
export function readRemoteScreen(term: Pick<Terminal, 'cols' | 'rows' | 'buffer'>, choice?: RemoteScreen['choice']): RemoteScreen {
  const { cols, rows } = term
  const buffer = term.buffer.active
  const lineAt = (i: number) => buffer.getLine(buffer.baseY + i)
  return {
    rows: Array.from({ length: rows }, (_, i) => visibleLineText(lineAt(i), cols)),
    cols, cursor: buffer.cursorY, choice,
    wrapped: i => lineAt(i)?.isWrapped === true,
    activeTab: i => {
      const line = lineAt(i)
      if (!line) return
      const cell = buffer.getNullCell()
      let start = -1, end = -1
      for (let x = 0; x < Math.min(line.length, cols); x++) {
        if (!line.getCell(x, cell)?.isInverse()) continue
        if (start === -1) start = x
        else if (x !== end) return
        end = x + 1
      }
      if (start >= 0) return line.translateToString(false, start, end).trimEnd()
    },
    plain: i => {
      const line = lineAt(i)
      return line ? draftRow(line, buffer.getNullCell(), cols).text : ''
    },
    rowWidth: i => {
      const line = lineAt(i)
      return line ? rowWidth(line, buffer.getNullCell(), cols) : 0
    },
    typed: i => {
      const line = lineAt(i)
      if (!line) return ''
      const cell = buffer.getNullCell()
      let text = ''
      for (let x = 0; x < Math.min(line.length, cols); x++) {
        line.getCell(x, cell)
        if (cell.getWidth()) text += (cell.isFgDefault() && cell.getChars()) || ' '
      }
      return text.trimEnd()
    },
    drawnCursor: i => {
      const line = lineAt(i)
      if (!line) return
      const cell = buffer.getNullCell()
      let found: number | undefined
      for (let x = 0; x < Math.min(line.length, cols); x++) {
        if (!line.getCell(x, cell)?.isInverse()) continue
        if (found !== undefined) return undefined
        found = x
      }
      return found
    }
  }
}
