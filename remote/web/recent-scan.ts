import { RECENT_SCAN_INTERVAL_MS } from '../../src/remote/protocol'

// Both history and New session use the same desktop scan budget.
let nextScan = 0
export function scanDelay() {
  return Math.max(0, Math.ceil(nextScan - performance.now()))
}
export function deferScan() {
  nextScan = performance.now() + RECENT_SCAN_INTERVAL_MS
}
