// Settings lives in a portal. Capture a reader's row before the new CSS
// changes its position or the browser clamps scrollTop in a shorter list.
type Capture = () => (() => void) | undefined
const readers = new Set<Capture>()

export function preserveReadingPosition(capture: Capture) {
  readers.add(capture)
  return () => { readers.delete(capture) }
}

export function reflowText(apply: () => void) {
  const restore = Array.from(readers, capture => capture())
  apply()
  for (const reset of restore) reset?.()
}
