import { describe, expect, it } from 'vitest'
import { reconcileRequests, type TaskRequest } from './task-requests'

const job: TaskRequest = {
  taskId: 'original', agent: 'Codex', pane: 'pane-1', cwd: 'C:\\work',
  kind: 'test', command: 'echo  <value>', priority: 'Idle',
  maxRunMinutes: 10, waitMinutes: 20, noRebalance: false, urgent: false,
  expiresInSeconds: 100
}

describe('one-time desktop review', () => {
  it('pins a review across reordering and prevents extending its deadline', () => {
    const [item] = reconcileRequests([], [job], 1000)
    const [, latest] = reconcileRequests([item], [{ ...job, taskId: 'extra' }, { ...job }], 3000)
    expect(latest.request).toBe(item.request)
    expect(latest.deadline).toBe(101000)
    expect(reconcileRequests([item], [job], item.deadline)).toEqual([])
  })

  it('invalidates an open decision if any approval field changes', () => {
    const [item] = reconcileRequests([], [job], 0)
    for (const change of [
      { title: 'Run tests' }, { taskId: 'other' }, { pane: 'other' }, { agent: 'other' }, { cwd: 'C:\\work2' },
      { kind: 'build' as const }, { priority: 'BelowNormal' as const }, { urgent: true },
      { noRebalance: true }, { command: job.command + ' ' }, { waitMinutes: 30 }, { maxRunMinutes: 30 }
    ]) {
      const [next] = reconcileRequests([item], [{ ...job, ...change }], 1000)
      expect(next.request).not.toBe(item.request)
    }
  })

  it('filters expired, duplicate and malformed offers before displaying any command', () => {
    expect(reconcileRequests([], [job, job], 0)).toEqual([])
    for (const change of [
      { title: 'a\u202e' }, { title: 'x'.repeat(81) }, { expiresInSeconds: 0 }, { expiresInSeconds: NaN }, { taskId: '' },
      { command: 'echo\u202e' }, { command: 'echo\nsecond' },
      { command: 'x'.repeat(4097) }, { command: 'á'.repeat(2049) },
      { waitMinutes: 361 }, { maxRunMinutes: 121 }, { maxRunMinutes: 0 }
    ]) {
      expect(reconcileRequests([], [{ ...job, ...change }], 0)).toEqual([])
    }
  })
})
