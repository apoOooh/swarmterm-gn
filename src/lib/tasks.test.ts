import { describe, expect, it } from 'vitest'
import { taskDetail, type TaskEntry } from './tasks'

const base: TaskEntry = {
  id: '42-123', pid: 42, kind: 'test', state: 'waiting', cwd: 'sample',
  maxRunMinutes: 5, queuedMs: 2000, startedMs: null, cpus: [], threads: 0,
  priority: 'Idle', urgent: false, noRebalance: false
}

describe('task details', () => {
  it('distinguishes fixed benchmarks from ordinary waiters and clips clock skew', () => {
    expect(taskDetail(base, 1000)).toBe('Queued for 0:00')
    expect(taskDetail({ ...base, noRebalance: true }, 65000)).toBe('Queued for 1:03 · P-cores only')
  })
  it('measures a running task from actual admission and lists its logical CPUs', () => {
    expect(taskDetail({ ...base, state: 'running', startedMs: 9000, cpus: [4, 5, 23], threads: 22 }, 71000))
      .toBe('1:02 / 5 min · CPUs 4, 5, 23 · 22 threads')
  })
})
