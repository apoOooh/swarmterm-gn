/**
 * Persisted account pool reset waits (SWA-115). The rotation store is memory
 * only, but a wait must survive a restart or sleep ("after sleep/restart a
 * due wait resumes without asking", user decision 2026-12-11). Keyed by the
 * agent session id: the one pane identity that survives a restore (runtime
 * terminal ids are reallocated). Holds ids and times only — never prompts
 * or output.
 */
import type { MemberId } from './pool-rotation'

export const POOL_WAITS_STORAGE_KEY = 'swarmterm.poolWaits'
/** Longer than the weekly window plus slack: older entries are dead. */
export const POOL_WAIT_MAX_AGE_MS = 8 * 24 * 60 * 60_000

export interface PoolWaitEntry {
  sessionId: string
  poolId: string
  fromAccount: MemberId
  resumeAt: number
  waitingSince: number
  hardLimit: boolean
  handoffDir?: string
  mode: 'resume' | 'notify'
}

export interface PoolWaitStorage {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
}

function validEntry(v: unknown): PoolWaitEntry | undefined {
  if (typeof v !== 'object' || v === null) return undefined
  const o = v as Record<string, unknown>
  const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)
  if (typeof o.sessionId !== 'string' || o.sessionId === '' || typeof o.poolId !== 'string' || o.poolId === '') return undefined
  if (!(o.fromAccount === null || typeof o.fromAccount === 'string')) return undefined
  if (!num(o.resumeAt) || !num(o.waitingSince) || typeof o.hardLimit !== 'boolean') return undefined
  if (o.mode !== 'resume' && o.mode !== 'notify') return undefined
  if (o.handoffDir !== undefined && typeof o.handoffDir !== 'string') return undefined
  const entry: PoolWaitEntry = {
    sessionId: o.sessionId,
    poolId: o.poolId,
    fromAccount: o.fromAccount,
    resumeAt: o.resumeAt,
    waitingSince: o.waitingSince,
    hardLimit: o.hardLimit,
    mode: o.mode
  }
  if (typeof o.handoffDir === 'string') entry.handoffDir = o.handoffDir
  return entry
}

/** Tolerant: an invalid entry is dropped alone, a broken blob reads as empty. */
export function readPoolWaits(storage: PoolWaitStorage, now: number): Record<string, PoolWaitEntry> {
  let parsed: unknown
  try {
    parsed = JSON.parse(storage.getItem(POOL_WAITS_STORAGE_KEY) ?? '{}')
  } catch {
    return {}
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
  const out: Record<string, PoolWaitEntry> = {}
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const entry = validEntry(value)
    if (entry === undefined || entry.sessionId !== key) continue
    if (now - entry.waitingSince > POOL_WAIT_MAX_AGE_MS) continue
    out[key] = entry
  }
  return out
}

function write(storage: PoolWaitStorage, all: Record<string, PoolWaitEntry>): void {
  try {
    storage.setItem(POOL_WAITS_STORAGE_KEY, JSON.stringify(all))
  } catch {
    // Quota or a disabled storage: the wait still runs in memory.
  }
}

export function savePoolWait(storage: PoolWaitStorage, entry: PoolWaitEntry, now: number): void {
  write(storage, { ...readPoolWaits(storage, now), [entry.sessionId]: entry })
}

export function deletePoolWait(storage: PoolWaitStorage, sessionId: string, now: number): void {
  const all = readPoolWaits(storage, now)
  if (!(sessionId in all)) return
  delete all[sessionId]
  write(storage, all)
}
