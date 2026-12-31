import type { RotationEvent } from '@/lib/pool-notify'
import { usageWindow, type AccountUsage } from '@/lib/account-usage'

export const poolEvents = {
  switched: 'switched', failed: 'failed', unverified: 'unverified', exhausted: 'exhausted',
  'no-target': 'noTarget', available: 'available', resumed: 'resumed', 'resume-failed': 'resumeFailed',
  'continue-not-sent': 'continueFailed',
  // Desktop only: `switched` or `failed` follows and is what a phone acts on.
  'not-warned': undefined,
} as const satisfies Record<RotationEvent['kind'], string | undefined>
export type AccountEvent = NonNullable<typeof poolEvents[keyof typeof poolEvents]> | 'last' | 'paused' |
  'login' | 'billing' | 'stale' | 'fresh' | 'fiveWarn' | 'weekWarn' | 'fiveLimit' | 'weekLimit' | 'fiveReset' | 'weekReset'
export type AlertChange = { event: AccountEvent; from?: number; to?: number }
type Reading = { at: number; cycle: number; high: number; reset?: number }

// A refreshed partial sample must not advance the other window. Treat a
// changed reset estimate as the same cycle until the old boundary passes.
export class QuotaTracker {
  private readings = new Map<string, Reading>()
  hardLimit(name: 'fiveHour' | 'sevenDay', at: number, reset: number) {
    if (reset <= at) return
    this.readings.set(name, { at, cycle: at, high: 100, reset })
  }

  observe(name: 'fiveHour' | 'sevenDay', usage: AccountUsage, now: number): AlertChange[] {
    const w = usageWindow(usage, name, now)
    if (!w) return []
    const at = w.sampledAt ?? usage.at
    const reset = w.resetsAt ? w.resetsAt * 1000 : undefined
    const prev = this.readings.get(name)
    if (at <= (prev?.at ?? -1) || (reset && reset <= now) || now - at > 15 * 60_000) return []
    const five = name === 'fiveHour'
    const newCycle = prev?.reset !== undefined && at >= prev.reset
    const elapsed = prev && !prev.reset && at - prev.cycle >= (five ? 5 : 168) * 3600_000
    const prior = newCycle || elapsed ? undefined : prev
    const to = Math.floor(w.pct)
    this.readings.set(name, { at, cycle: prior?.cycle ?? w.cycleAt ?? at, high: Math.max(prior?.high ?? 0, to), reset: reset ?? prior?.reset })
    const events: AlertChange[] = []
    if (newCycle && to < 100) events.push({ event: five ? 'fiveReset' : 'weekReset' })
    if (to === 100 && prior?.high !== 100) events.push({ event: five ? 'fiveLimit' : 'weekLimit', ...(prior && { from: prior.high, to }) })
    else if (prior && to < 100 && Math.floor(to / 5) > Math.floor(prior.high / 5))
      events.push({ event: five ? 'fiveWarn' : 'weekWarn', from: prior.high, to })
    return events
  }
}
