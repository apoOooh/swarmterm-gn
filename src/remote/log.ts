import { appendRemoteLog } from '@/tauri/diagnostics'

type Fields = Record<string, string | number | boolean | undefined>

/** Operation names come from the phone. Log only what looks like one. */
export const opName = (op: unknown) =>
  typeof op === 'string' && /^[a-z]{1,16}\.[a-z]{1,16}$/.test(op) ? op : op === 'watch' ? op : 'other'

/**
 * One line in `diagnostics\remote-connection.log`. Callers pass fixed words,
 * counts and durations, never message text, titles, paths, IDs or tokens.
 */
export function remoteLog(event: string, fields: Fields = {}) {
  appendRemoteLog(JSON.stringify({ event, ...fields }))
}
