/**
 * Account pool notifications (SWA-111): one place for the wording of every
 * rotation event. Pure: returns the center entry and whether the event may
 * also chime / raise a system notification (per the pool switches in
 * Settings → Notifications). The center always records it.
 */
import type { NewCenterEntry } from '@/lib/notification-center'
import { poolNotificationEnabled, type NotificationPrefs, type PoolNotificationEvent } from '@/lib/notification-pref'

export type RotationEvent =
  | { kind: 'switched'; from: string; to: string }
  | { kind: 'exhausted'; resumeAt?: number }
  | { kind: 'resumed' }
  | { kind: 'failed'; error: string }
  /** SWA-115, `whenExhausted: 'notify'`: free again, nothing was sent. */
  | { kind: 'available' }
  /** SWA-115: the continue prompt after a reset did not go out. */
  | { kind: 'resume-failed'; error: string }
  /** SWA-114: the switch applied, but the continue prompt did not go out. */
  | { kind: 'continue-not-sent'; error: string }
  | { kind: 'unverified'; error: string }
  /** The wrap-up notice never reached the agent; the pane moves anyway. */
  | { kind: 'not-warned' }
  /** SWA-119: threshold crossed, no other member usable; the pane keeps working. */
  | { kind: 'no-target'; earliestFree?: number }

const PREF: Partial<Record<RotationEvent['kind'], PoolNotificationEvent>> = {
  switched: 'switched',
  exhausted: 'exhausted',
  resumed: 'resumed',
  available: 'resumed',
  // A full pool is the same situation as "all accounts used up", one step
  // earlier: one switch for both (user decision 2026-12-13).
  'no-target': 'exhausted'
}

const clock = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

export function rotationTitle(e: RotationEvent): string {
  switch (e.kind) {
    case 'switched':
      return `Account pool: moved from ${e.from} to ${e.to}`
    case 'exhausted':
      return e.resumeAt === undefined ? 'Account pool: all accounts used up' : `Account pool: all accounts used up, resumes at ${clock(e.resumeAt)}`
    case 'resumed':
      return 'Account pool: resumed after the reset'
    case 'failed':
      return `Account pool: switch failed, staying on the current account (${e.error})`
    case 'available':
      return 'Account pool: an account is free again'
    case 'resume-failed':
      return `Account pool: the limit has reset, but the continue prompt was not sent (${e.error})`
    case 'continue-not-sent':
      return `Account pool: switched, but the continue prompt was not sent (${e.error})`
    case 'unverified':
      return `Account pool: could not confirm the resumed conversation (${e.error})`
    case 'not-warned':
      return 'Account pool: the agent could not be told to wrap up; the pane still moves to the next account once it is idle'
    case 'no-target':
      return e.earliestFree === undefined
        ? 'Account pool: above the threshold, but no other account is free; the pane keeps working'
        : `Account pool: above the threshold, but no other account is free until ${clock(e.earliestFree)}; the pane keeps working`
  }
}

export function rotationEntry(terminalId: string, detail: string, e: RotationEvent, at: number): NewCenterEntry {
  return { kind: 'pool', terminalId, title: rotationTitle(e), detail, at }
}

/** Failures always alert; the three routine events follow the user's switches. */
export function rotationAlerts(prefs: NotificationPrefs, e: RotationEvent): boolean {
  const pref = PREF[e.kind]
  return pref === undefined ? true : poolNotificationEnabled(prefs, pref)
}
