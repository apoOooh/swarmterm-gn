/** Why the desktop could not take over. Shown to the user as a fixed code, so
 * these never carry ids, paths or the text of an error. */
export const hostFailures = {
  'host-discovery-timeout': 'The desktop timed out waiting for terminal host discovery.',
  'host-note': 'The desktop could not check which terminal hosts are running.',
  'host-settle': 'A terminal host could not be reached during discovery.',
  'host-hidden': 'A terminal host may still have sessions the desktop cannot see.',
  'host-generation': 'A running session no longer matches the original startup process.',
  'host-busy': 'A session is still being attached to the desktop.',
  'host-list-timeout': 'The terminal host took too long to list its sessions.',
  'host-list-lost': 'The terminal host connection was lost while listing sessions.',
  'host-list': 'The terminal host could not list its sessions.',
  'host-reconnect': 'The desktop could not reconnect to the terminal host to check its sessions.',
  'host-retry-timeout': 'The terminal host took too long to list sessions after reconnecting.',
  'host-retry-lost': 'The terminal host disconnected again while listing sessions.',
  'host-retry-list': 'The terminal host could not list sessions after reconnecting.',
  'host-invalid': 'The terminal host reported an invalid session identifier.',
} as const

export type TakeoverFailure =
  | 'lease' | 'worker' | keyof typeof hostFailures | 'list' | 'storage'
  | 'missing' | 'generation' | 'workspace' | 'owner' | 'unexpected'

export class TakeoverError extends Error {
  constructor(readonly failure: TakeoverFailure) {
    super('Takeover failed: ' + failure)
  }
}

/** Fixed answers from remote_boot.rs before terminal discovery. */
export const NATIVE_FAILURES: Record<string, TakeoverFailure> = {
  'Desktop lease unavailable': 'lease',
  'Worker state unavailable': 'worker',
  'Drain reply missing': 'worker',
  'Invalid generations': 'worker',
}

/** Exact matches only: an unknown text must not pass for a known cause. */
export function takeoverFailure(error: unknown): TakeoverFailure {
  if (error instanceof TakeoverError) return error.failure
  if (typeof error !== 'string') return 'unexpected'
  if (Object.hasOwn(hostFailures, error)) return error as keyof typeof hostFailures
  return Object.hasOwn(NATIVE_FAILURES, error) ? NATIVE_FAILURES[error] : 'unexpected'
}
