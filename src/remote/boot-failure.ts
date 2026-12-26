/** Why the desktop could not take over. Shown to the user as a fixed code, so
 * these never carry ids, paths or the text of an error. */
export type TakeoverFailure =
  | 'lease' | 'worker' | 'host' | 'list' | 'storage'
  | 'missing' | 'generation' | 'workspace' | 'owner' | 'unexpected'

export class TakeoverError extends Error {
  constructor(readonly failure: TakeoverFailure) {
    super('Takeover failed: ' + failure)
  }
}

/** The fixed answers of `src-tauri/src/remote_boot.rs` (a test compares them).
 * 'host' also covers a generation that differs from the worker's report: the
 * backend does not tell them apart, so nothing here is retried by itself. */
export const NATIVE_FAILURES: Record<string, TakeoverFailure> = {
  'Desktop lease unavailable': 'lease',
  'Worker state unavailable': 'worker',
  'Drain reply missing': 'worker',
  'Invalid generations': 'worker',
  'Terminal host discovery failed': 'host',
  'Invalid discovered generation': 'host',
}

/** Exact matches only: an unknown text must not pass for a known cause. */
export function takeoverFailure(error: unknown): TakeoverFailure {
  if (error instanceof TakeoverError) return error.failure
  return typeof error === 'string' && Object.hasOwn(NATIVE_FAILURES, error) ? NATIVE_FAILURES[error] : 'unexpected'
}
