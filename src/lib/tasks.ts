/** Keep the queue schema aligned with swarmterm_task::Snapshot. */
export interface TaskEntry {
  id: string
  pid: number
  kind: 'build' | 'test'
  state: 'running' | 'waiting'
  cwd: string
  maxRunMinutes: number
  queuedMs: number
  startedMs: number | null
  cpus: number[]
  privateBytes?: number | null
  privateSampledMs?: number | null
  threads: number
  priority: 'Idle' | 'BelowNormal'
  urgent: boolean
  pending?: 'abort' | 'cancel' | null
  waitReason?: string | null
  label?: string
  estimateGb?: number
  peakBytes?: number | null
  physicalCores?: number
  tuningFailures?: number
  noRebalance: boolean
}

export interface TaskSnapshot {
  pool?: TaskSettings['pool'] | null
  stagingFailed?: boolean
  version: 1
  queueId: string
  entries: TaskEntry[]
}

export function taskDetail(entry: TaskEntry, now: number): string {
  const elapsed = Math.max(0, Math.floor((now - (entry.startedMs ?? entry.queuedMs)) / 1000))
  const time = Math.floor(elapsed / 60) + ':' + String(elapsed % 60).padStart(2, '0')
  if (entry.state === 'waiting') {
    return 'Queued for ' + time + (entry.noRebalance ? ' · P-cores only' : '')
  }
  const memory = entry.privateBytes != null && entry.privateSampledMs != null &&
    now >= entry.privateSampledMs && now - entry.privateSampledMs < 10_000
    ? ' · ' + Math.round(entry.privateBytes / 1048576) + ' MiB private' : ''
  return time + ' / ' + entry.maxRunMinutes + ' min · CPUs ' + entry.cpus.join(', ') +
    ' · ' + entry.threads + (entry.threads === 1 ? ' thread' : ' threads') + memory
}

export interface TaskPolicy {
  version: number
  fingerprint: string
  reservedCpus: number[] | null
  maxShare: number | null
  loneShare: number | null
  previewCommands: boolean
}

export interface TaskSettings {
  location: string
  policy: TaskPolicy
  binding: { directory: string; script: string; digest: string } | null
  pool: {
    total: number; free: number; share: number; maxShare: number; loneShare: number
    reservedCpus: number[]; excludedCpus: number[]; excludedGroups: number[]
    availableBytes?: number | null; totalBytes?: number | null
    units: number[][]; pCores: number; fingerprint: string; recovering: boolean
  }
}
