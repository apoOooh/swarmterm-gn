import { visibleLineText } from './terminal-screen'

type Terminal = Pick<import('@xterm/headless').Terminal, 'registerMarker' | 'buffer' | 'cols'>
type Marker = NonNullable<ReturnType<Terminal['registerMarker']>>
const historyMarkers = new WeakMap<Terminal, Marker>()
const liveMarkers = new WeakMap<Terminal, Marker[]>()

/** Keep the boundary of each recently published viewport. On a busy pane
 * baseY may already have advanced when the phone first asks for history.
 * No rows are copied. Pages already being read use their own marker. */
export function liveBoundary(term?: Terminal) {
  if (!term) return
  const buffer = term.buffer.active
  if (buffer.type !== 'normal' || !buffer.baseY) return
  const live = liveMarkers.get(term) ?? []
  const last = live.at(-1)
  if (last && !last.isDisposed && last.line === buffer.baseY) return last.id + 1
  const marker = term.registerMarker(-buffer.cursorY)
  if (!marker) return
  if (live.length >= 120) live.shift()!.dispose()
  live.push(marker)
  liveMarkers.set(term, live)
  return marker.id + 1
}

/** Read retained normal-buffer rows strictly above the requested marker.
 * If it was trimmed or expired, never splice mismatched pages. */
export function readBufferHistory(term: Terminal | undefined, offset: number) {
  if (!term) return
  const buffer = term.buffer.active
  if (buffer.type !== 'normal') return
  const last = historyMarkers.get(term)
  const boundary = last && offset === last.id + 1 ? last : liveMarkers.get(term)?.find(m => m.id + 1 === offset)
  if (!boundary || boundary.isDisposed) return
  const end = boundary.line
  const rows: string[] = []
  let length = 0
  let start = end
  while (start && rows.length < 200) {
    const row = visibleLineText(buffer.getLine(start - 1), term.cols)
    if (length + row.length + 1 > 60000) break
    rows.push(row)
    length += row.length + 1
    start--
  }
  if (start === end && end) return
  last?.dispose()
  historyMarkers.delete(term)
  const marker = start ? term.registerMarker(start - buffer.baseY - buffer.cursorY) : undefined
  if (start && !marker) return
  if (marker) historyMarkers.set(term, marker)
  return { scrollback: rows.reverse().join('\n'), olderOutput: marker && marker.id + 1 }
}

export function clippedDialog(agent: string, rows: readonly string[]) {
  return agent === 'claude-code' &&
    rows.filter(row => row.trim()).slice(-5).some(row => /^\s*[↑↓] *[\d.,]+k? more lines?\b/i.test(row))
}
