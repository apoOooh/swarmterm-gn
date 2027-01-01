import type { RotationReason } from './pool-rotation'

const reset = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })

// This describes the source sample. The live percentages may already belong
// to the next account, and a pending rotation can still be cancelled.
export function poolReasonText(reason: RotationReason): string {
  const label = reason.window === 'five-hour' ? '5-hour' : 'Weekly'
  const usage = reason.pct === undefined ? 'limit' : 'usage ' + Math.round(reason.pct) + '%'
  const time = reason.resetsAt ? reset.format(reason.resetsAt * 1000) : 'unknown'
  return `Last pool trigger · ${label} ${usage} · Threshold ${reason.threshold}% · Reset ${time}`
}
