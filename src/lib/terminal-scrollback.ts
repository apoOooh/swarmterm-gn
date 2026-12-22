/** Read only retained normal-buffer rows, strictly above the live viewport.
 * A single marker per terminal follows output and ring-buffer trimming. If
 * another reader replaced it or it expired, never splice mismatched pages. */
type Terminal = Pick<import('@xterm/headless').Terminal, 'registerMarker' | 'buffer'>
const historyMarkers = new WeakMap<Terminal, ReturnType<Terminal['registerMarker']>>()
export function readBufferHistory(term: Terminal | undefined, offset: number) {
  if (!term) return
  const buffer = term.buffer.active
  if (buffer.type !== 'normal') return offset ? undefined : { scrollback: '' }
  const last = historyMarkers.get(term)
  if (offset && (!last || last.isDisposed || offset !== last.id + 1)) return
  const end = offset ? last!.line : buffer.baseY
  const rows: string[] = []
  let length = 0
  let start = end
  while (start && rows.length < 200) {
    const row = buffer.getLine(start - 1)?.translateToString(true) ?? ''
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
