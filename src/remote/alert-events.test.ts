import { expect, test } from 'vitest'
import { QuotaTracker } from './alert-events'
import { waitingEvent } from './waiting-event'

test('each quota window reports only new crossings and a fresh reset', () => {
  const meter = new QuotaTracker()
  const sample = (at: number, pct: number, resetsAt = 10) =>
    meter.observe('fiveHour', { at, fiveHour: { pct, resetsAt } }, at)
  expect(sample(1000, 79)).toEqual([])
  expect(sample(2000, 94.7)).toEqual([{event:'fiveWarn', from:79, to:94}])
  expect(sample(2000, 100)).toEqual([])
  expect(sample(3000, 70)).toEqual([])
  expect(sample(4000, 93)).toEqual([])
  expect(sample(5000, 100)).toEqual([{event:'fiveLimit', from:94, to:100}])
  expect(sample(6000, 100)).toEqual([])
  expect(sample(11000, 4, 20)).toEqual([{event:'fiveReset'}])
  expect(sample(12000, 5, 20)).toEqual([{event:'fiveWarn', from:4, to:5}])
  expect(meter.observe('sevenDay', { at:12000, sevenDay:{pct:100} }, 12000)).toEqual([{event:'weekLimit'}])
})

test('a verified hook-only limit needs new data after its reset boundary', () => {
  const meter = new QuotaTracker()
  meter.hardLimit('fiveHour', 1000, 5000)
  expect(meter.observe('fiveHour', { at:2000, fiveHour:{pct:99} }, 2000)).toEqual([])
  expect(meter.observe('fiveHour', { at:6000, fiveHour:{pct:2} }, 6000)).toEqual([{event:'fiveReset'}])
})

test('old, invalid, expired and unrefreshed retained windows cannot notify', () => {
  const meter = new QuotaTracker()
  for (const w of [{pct:101}, {pct:100, resetsAt:8}, {pct:100, sampledAt:12}, {pct:NaN}])
    expect(meter.observe('fiveHour', { at:2_000_000, fiveHour:w }, 2_000_000)).toEqual([])
  const read = (at:number, pct:number) => meter.observe('fiveHour', { at, fiveHour:{pct} }, at)
  expect(read(3_000_000, 100)).toEqual([{event:'fiveLimit'}])
  expect(read(23_000_000, 20)).toEqual([])
  expect(read(23_001_000, 90)).toEqual([{event:'fiveWarn', from:20, to:90}])
})

test('waiting categories require a current dialog and never include private text', () => {
  expect(waitingEvent('private', true, true)).toBe('question')
  expect(waitingEvent('Ready to code?\n❯ Yes, proceed', false, true)).toBe('plan')
  expect(waitingEvent('Usage limit reached\n❯ Use extra usage', false, true)).toBe('continue')
  expect(waitingEvent('Do you want to proceed?\n❯ Yes', false, true)).toBe('permission')
  expect(waitingEvent('Ready to code?', false, false)).toBe('other')
  expect(waitingEvent('This session belongs to another account\nLogged in as Private\n❯ Exit Claude Code\nChange login\nCopy to Private and continue\nenter to confirm · esc to exit', false, false)).toBe('transfer')
})
