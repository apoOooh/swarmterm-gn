import { describe, expect, it } from 'vitest'
import { POOL_WAITS_STORAGE_KEY, POOL_WAIT_MAX_AGE_MS, deletePoolWait, readPoolWaits, savePoolWait, type PoolWaitEntry, type PoolWaitStorage } from './pool-wait-storage'

const NOW = 1_800_000_000_000

function fakeStorage(initial?: string): PoolWaitStorage & { data: Map<string, string> } {
  const data = new Map<string, string>()
  if (initial !== undefined) data.set(POOL_WAITS_STORAGE_KEY, initial)
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) }
}

const entry = (sessionId: string, extra: Partial<PoolWaitEntry> = {}): PoolWaitEntry => ({
  sessionId, poolId: 'p1', fromAccount: 'a', resumeAt: NOW + 1000, waitingSince: NOW, hardLimit: true, mode: 'resume', ...extra
})

describe('pool wait storage', () => {
  it('round-trips entries keyed by session', () => {
    const s = fakeStorage()
    savePoolWait(s, entry('s1', { handoffDir: 'C:/h' }), NOW)
    savePoolWait(s, entry('s2', { fromAccount: null, mode: 'notify', hardLimit: false }), NOW)
    expect(readPoolWaits(s, NOW)).toEqual({ s1: entry('s1', { handoffDir: 'C:/h' }), s2: entry('s2', { fromAccount: null, mode: 'notify', hardLimit: false }) })
    deletePoolWait(s, 's1', NOW)
    expect(Object.keys(readPoolWaits(s, NOW))).toEqual(['s2'])
  })

  it('drops entries older than eight days', () => {
    const s = fakeStorage()
    savePoolWait(s, entry('old', { waitingSince: NOW - POOL_WAIT_MAX_AGE_MS - 1 }), NOW)
    savePoolWait(s, entry('new'), NOW)
    expect(Object.keys(readPoolWaits(s, NOW))).toEqual(['new'])
  })

  it('drops invalid entries alone and survives a broken blob', () => {
    const blob = JSON.stringify({
      ok: entry('ok'),
      wrongKey: entry('other'),
      badMode: { ...entry('badMode'), mode: 'x' },
      badTime: { ...entry('badTime'), resumeAt: 'soon' },
      badAccount: { ...entry('badAccount'), fromAccount: 3 },
      junk: 5
    })
    expect(Object.keys(readPoolWaits(fakeStorage(blob), NOW))).toEqual(['ok'])
    expect(readPoolWaits(fakeStorage('{not json'), NOW)).toEqual({})
    expect(readPoolWaits(fakeStorage('[1]'), NOW)).toEqual({})
    expect(readPoolWaits(fakeStorage(), NOW)).toEqual({})
  })

  it('ignores a failing setItem', () => {
    const s: PoolWaitStorage = { getItem: () => null, setItem: () => { throw new Error('quota') } }
    expect(() => savePoolWait(s, entry('s1'), NOW)).not.toThrow()
  })
})
