import type { Kind } from './push-subscription'
import { valid } from '../../src/remote/channel'

export type Policy = { events: string[]; five?: number[]; week?: number[]; excluded?: string[] }
export type Policies = Partial<Record<Kind, Policy>>
export type Group = { name: string; kind: Kind; choices: Record<string, string>; note?: string }
export const requests: Group = {
  name: 'Agent requests', kind: 'waiting',
  choices: {
    question: 'Question', permission: 'Permission request', plan: 'Plan approval',
    transfer: 'Account transfer confirmation', continue: 'Continue after limit', other: 'Other input needed',
  },
  note: 'After ten seconds. Unrecognized requests and requests from older PCs count as other input.',
}
export const groups: Group[] = [
  requests,
  {
    name: 'Usage and limits', kind: 'account',
    choices: {
      fiveWarn: 'Five-hour warning', weekWarn: 'Weekly warning',
      fiveLimit: 'Five-hour limit reached', weekLimit: 'Weekly limit reached',
      fiveReset: 'Five-hour limit reset', weekReset: 'Weekly limit reset',
    },
    note: 'Claude Code and Codex, with fresh usage data. Warning levels never affect automatic switching.',
  },
  {
    name: 'Pool capacity', kind: 'account',
    choices: {
      last: 'Last usable account', noTarget: 'No eligible alternative', exhausted: 'All accounts exhausted',
      available: 'An account is available again',
    },
    note: 'Claude Code pools only.',
  },
  {
    name: 'Switching and recovery', kind: 'account',
    choices: {
      switched: 'Account switched', failed: 'Switch failed', unverified: 'Switch could not be verified',
      continueFailed: 'Continuation failed after switching', paused: 'Waiting for an account',
      resumed: 'Work resumed', resumeFailed: 'Automatic resume failed',
    },
    note: 'Claude Code pools only.',
  },
  {
    name: 'Account health', kind: 'account',
    note: 'Billing issues and failed or restored usage checks are available for Claude Code only.',
    choices: {
      login: 'Sign-in required', billing: 'Billing or subscription issue',
      stale: 'Usage data unavailable', fresh: 'Usage data restored',
    },
  },
]
export const recommended: Policies = {
  waiting: { events: Object.keys(requests.choices) },
  admin: { events: ['admin'] },
  account: {
    events: ['fiveLimit', 'weekLimit', 'exhausted', 'noTarget', 'paused', 'failed', 'unverified', 'continueFailed',
      'resumeFailed', 'login', 'billing'],
    five: [90], week: [95],
  },
}

export function parsePolicy(kind: Kind, value: unknown): Policy {
  if (kind === 'admin' || (kind === 'waiting' && value == null)) return recommended[kind]!
  if (!value || typeof value !== 'object') throw Error()
  const { events, five, week, excluded } = value as Policy
  const allowed = groups.filter(group => group.kind === kind).flatMap(group => Object.keys(group.choices))
  if (!Array.isArray(events) || !events.every(event => allowed.includes(event))) throw Error()
  if (kind === 'waiting') return { events }
  for (const list of [five, week]) {
    if (list !== undefined && (!Array.isArray(list) ||
        !list.every(level => Number.isInteger(level) && level > 0 && level <= 95 && level % 5 === 0))) throw Error()
  }
  if (excluded !== undefined && (!Array.isArray(excluded) || !excluded.every(valid) || excluded.length > 16)) throw Error()
  return { events, five: five?.length ? five : [90], week: week?.length ? week : [95], excluded }
}
// When the last account switch is muted there is no active subscription.
// Remember only its filter and numeric levels, never a name or an active policy.
const dormant = 'swarmterm.accountFilter.'
export function rememberFilter(pc: string, policy: Policy) {
  const { five, week, excluded } = policy
  localStorage.setItem(dormant + pc, JSON.stringify({ events: [], five, week, excluded }))
}
export function inactiveFilter(pc: string): Policy {
  try {
    const saved = localStorage.getItem(dormant + pc)
    if (saved) return { ...parsePolicy('account', JSON.parse(saved)), events: [] }
  } catch { /* No saved preferences in this browser. */ }
  return { events: [] }
}
export function clearFilters(pc?: string) {
  try {
    for (const key of Object.keys(localStorage)) {
      if ([dormant, 'swarmterm.muted.'].some(prefix => key.startsWith(prefix + (pc ?? ''))))
        localStorage.removeItem(key)
    }
  } catch { /* Private storage may be unavailable. */ }
}
