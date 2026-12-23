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
  threads: number
  priority: 'Idle' | 'BelowNormal'
  urgent: boolean
  noRebalance: boolean
}

export interface TaskSnapshot {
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
  return time + ' / ' + entry.maxRunMinutes + ' min · CPUs ' + entry.cpus.join(', ') +
    ' · ' + entry.threads + (entry.threads === 1 ? ' thread' : ' threads')
}
