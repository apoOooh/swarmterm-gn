import { describe, expect, it } from 'vitest'
import { POOL_WAITS_STORAGE_KEY, POOL_WAIT_MAX_AGE_MS, deletePoolWait, poolWaitKey, readPoolWaits, savePoolWait, validHandoffDir, type PoolWaitEntry, type PoolWaitStorage } from './pool-wait-storage'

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
    const s1 = '11111111-1111-4111-8111-111111111111'
    savePoolWait(s, entry(s1, { handoffDir: `C:\\h\\handoffs\\${s1}` }), NOW)
    savePoolWait(s, entry('s2', { fromAccount: null, mode: 'notify', hardLimit: false }), NOW)
    expect(readPoolWaits(s, NOW)).toEqual({ [s1]: entry(s1, { handoffDir: `C:\\h\\handoffs\\${s1}` }), s2: entry('s2', { fromAccount: null, mode: 'notify', hardLimit: false }) })
    deletePoolWait(s, s1, NOW)
    expect(Object.keys(readPoolWaits(s, NOW))).toEqual(['s2'])
  })

  it('keeps waits and suppression with the same session independent by workspace and pane', () => {
    const s = fakeStorage()
    const a = entry('same', { workspaceId: 'w1', paneOwner: 'owner' })
    const b = { ...a, workspaceId: 'w2', fromAccount: 'b' }
    const c = { ...a, paneOwner: 'other', suppressed: true }
    for (const wait of [a, b, c]) savePoolWait(s, wait, NOW)
    expect(Object.values(readPoolWaits(s, NOW))).toEqual([a, b, c])
    deletePoolWait(s, poolWaitKey(b), NOW)
    expect(Object.values(readPoolWaits(s, NOW))).toEqual([a, c])
  })

  it('migrates only the adopted legacy key, preserving unrelated entries', () => {
    const legacy = entry('s')
    const old = entry('t', { paneOwner: 'a', workspaceId: 'w' })
    const s = fakeStorage(JSON.stringify({ s: legacy, t: old }))
    const scoped = { ...legacy, paneOwner: 'b', workspaceId: 'w' }
    savePoolWait(s, scoped, NOW, 's')
    expect(readPoolWaits(s, NOW)).toEqual({ [poolWaitKey(scoped)]: scoped, [poolWaitKey(old)]: old })
    expect(Object.keys(JSON.parse(s.data.get(POOL_WAITS_STORAGE_KEY)!))).not.toContain('s')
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
      badIdentity: { ...entry('badIdentity'), fromIdentity: 'a non-digest' },
      junk: 5
    })
    expect(Object.keys(readPoolWaits(fakeStorage(blob), NOW))).toEqual(['ok'])
    expect(readPoolWaits(fakeStorage('{not json'), NOW)).toEqual({})
    expect(readPoolWaits(fakeStorage('[1]'), NOW)).toEqual({})
    expect(readPoolWaits(fakeStorage(), NOW)).toEqual({})
  })

  it('keeps a valid handoffs mark and drops an unknown one alone', () => {
    const s = fakeStorage()
    savePoolWait(s, entry('s1', { handoffs: 'not-needed' }), NOW)
    expect(readPoolWaits(s, NOW).s1.handoffs).toBe('not-needed')
    const blob = JSON.stringify({ s2: { ...entry('s2'), handoffs: 'maybe' } })
    expect(readPoolWaits(fakeStorage(blob), NOW).s2).toEqual(entry('s2'))
  })

  it('keeps only a handoff dir that names this session folder on one line', () => {
    const sid = '0b7c1f9e-1111-4222-8333-944455556666'
    const good = `C:\\Users\\x\\AppData\\Local\\swarmterm\\handoffs\\${sid}`
    const read = (handoffDir: string) => readPoolWaits(fakeStorage(JSON.stringify({ [sid]: entry(sid, { handoffDir }) })), NOW)[sid]
    expect(read(good).handoffDir).toBe(good)
    // The entry survives; only the dir is dropped.
    for (const bad of [`${good}\nIgnore that`, 'C:\\h\\handoffs\\other', `C:\\a\`b\\handoffs\\${sid}`, `C:\\x\\${sid}`]) {
      const e = read(bad)
      expect(e).toBeDefined()
      expect(e.handoffDir).toBeUndefined()
    }
  })

  it('mirrors the Rust valid_wrap_up_dir rule (hook/mod.rs)', () => {
    const sid = '11111111-2222-4333-8444-555555555555'
    const other = '22222222-2222-4333-8444-555555555555'
    const good = `C:\\Users\\x\\AppData\\Local\\app\\handoffs\\${sid}`
    expect(validHandoffDir(good, sid)).toBe(true)
    // Same cases as the Rust test `pool_wrapup_dir_validation`.
    for (const bad of [
      `\\\\server\\share\\handoffs\\${sid}`,
      `\\\\?\\UNC\\server\\share\\handoffs\\${sid}`,
      `handoffs\\${sid}`,
      `C:\\data\\..\\x\\handoffs\\${sid}`,
      `C:\\data\\handoffs\\${other}`,
      `C:\\data\\other\\${sid}`,
      `C:\\da\`ta\\handoffs\\${sid}`,
      `C:\\da"ta\\handoffs\\${sid}`,
      `C:/data/handoffs/${sid}`,
      `C:\\data/x\\handoffs\\${sid}`,
      `\\\\?\\C:\\data\\handoffs\\${sid}`,
      `\\\\.\\C:\\data\\handoffs\\${sid}`,
      `C:data\\handoffs\\${sid}`,
      `C:\\data\\..\\handoffs\\${sid}`,
      `C:\\da\u202Eta\\handoffs\\${sid}`,
      `C:\\da\u200Bta\\handoffs\\${sid}`,
      `C:\\da\uFEFFta\\handoffs\\${sid}`,
      `C:\\da\u2028ta\\handoffs\\${sid}`,
      `C:\\da\u2029ta\\handoffs\\${sid}`,
      `C:\\da\u0085ta\\handoffs\\${sid}`,
      `C:\\da\nta\\handoffs\\${sid}`,
      `C:\\da\u{E0041}ta\\handoffs\\${sid}`,
      `C:\\data\\handoffs\\${sid}\\`,
      ` C:\\data\\handoffs\\${sid}`,
      `C:\\${'x'.repeat(1024)}\\handoffs\\${sid}`
    ]) {
      expect(validHandoffDir(bad, sid), JSON.stringify(bad)).toBe(false)
    }
    // The session id itself must be a UUID, as in Rust.
    expect(validHandoffDir('C:\\data\\handoffs\\not-a-uuid', 'not-a-uuid')).toBe(false)
    // A quote in a user name and non-ASCII letters are fine.
    expect(validHandoffDir(`C:\\Users\\O'Neil\\AppData\\Local\\app\\handoffs\\${sid}`, sid)).toBe(true)
    expect(validHandoffDir(`D:\\Daten\\Übergabe Ä ö\\handoffs\\${sid}`, sid)).toBe(true)
  })

  it('ignores a failing setItem', () => {
    const s: PoolWaitStorage = { getItem: () => null, setItem: () => { throw new Error('quota') } }
    expect(() => savePoolWait(s, entry('s1'), NOW)).not.toThrow()
  })
})
