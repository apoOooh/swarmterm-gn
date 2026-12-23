import { remoteTaskSample } from '@/tauri/tasks'
import type { RemoteTasks, RemoteTaskRow } from './protocol'

type LocalRow = Omit<RemoteTaskRow, 'ticket'> & { key: string }
export type Sample = Omit<RemoteTasks, 'rows'> & { rows: LocalRow[]; liveKeys: string[] }
type Result = { tasks: RemoteTasks } | { error: string }
const unavailable = { error: 'Task information is unavailable. Try again.' }

function connection() {
  return { labels: new Map<string, number>(), serial: 0, cached: undefined as Result | undefined, until: 0 }
}
let peer = connection()
let pending: Promise<Result> | undefined
export function clearTaskSample() {
  peer = connection()
}

// Only share a sample within the active authenticated peer. Never return
// native exceptions or process identities, even for a malformed ledger.
export function readTasks(): Promise<Result> {
  const owner = peer
  if (owner.cached && performance.now() < owner.until) return Promise.resolve(owner.cached)
  if (pending) return Promise.resolve({ error: 'Task monitor busy. Try again.' })
  pending = remoteTaskSample().then((sample): Result => {
    if (owner !== peer) return unavailable
    const rows = sample.rows.slice(0, 100).map(row => {
      let ticket = owner.labels.get(row.key)
      if (!ticket) {
        ticket = ++owner.serial
        owner.labels.set(row.key, ticket)
      }
      return { ticket, kind: row.kind, state: row.state, elapsedMs: row.elapsedMs, cpus: row.cpus,
        urgent: row.urgent, privateBytes: row.privateBytes, privateAgeMs: row.privateAgeMs }
    })
    const live = new Set(sample.liveKeys.slice(0, 1024))
    for (const key of owner.labels.keys()) if (!live.has(key)) owner.labels.delete(key)
    const { sampledAtMs, cpuPercent, physicalTotalBytes, physicalAvailableBytes, capacity, allocated,
      running, waiting, truncated, uninitialized } = sample
    return { tasks: { sampledAtMs, cpuPercent, physicalTotalBytes, physicalAvailableBytes,
      capacity, allocated, running, waiting, truncated, uninitialized, rows } }
  }).catch((error: unknown) => ({
    error: error === 'busy' ? 'Task monitor busy. Try again.' :
      error === 'invalid' ? 'The task queue needs attention on the PC.' : unavailable.error,
  })).then(result => {
    owner.cached = result
    owner.until = performance.now() + 2000
    return result
  }).finally(() => { pending = undefined })
  return pending
}
