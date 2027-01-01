import { expect, it } from 'vitest'
import { poolReasonText } from './pool-reason'

it('explains the source usage and threshold even after the pane changes accounts', () => {
  const resetsAt = Date.UTC(2027, 0, 3, 10, 30) / 1000
  const time = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(resetsAt * 1000)
  expect(poolReasonText({ window: 'seven-day', pct: 96, threshold: 95, resetsAt }))
    .toBe('Last pool trigger · Weekly usage 96% · Threshold 95% · Reset ' + time)
  expect(poolReasonText({ window: 'five-hour', threshold: 82 }))
    .toBe('Last pool trigger · 5-hour limit · Threshold 82% · Reset unknown')
})
