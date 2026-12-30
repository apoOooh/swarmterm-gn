/**
 * Persisted account pool reset waits (SWA-115). The rotation store is memory
 * only, but a wait must survive a restart or sleep ("after sleep/restart a
 * due wait resumes without asking", user decision 2026-12-11). Transfers
 * preserve the agent session id, so use the saved workspace and stable
 * leaf owner to distinguish its copies. Never store prompts or output.
 */
import type { MemberId } from './pool-rotation'

export const POOL_WAITS_STORAGE_KEY = 'swarmterm.poolWaits'
/** Longer than the weekly window plus slack: older entries are dead. */
export const POOL_WAIT_MAX_AGE_MS = 8 * 24 * 60 * 60_000

export interface PoolWaitEntry {
  sessionId: string
  /** Saved workspace and stable leaf owner, never the runtime terminal id. */
  workspaceId?: string
  paneOwner?: string
  /** Process proof for a surviving host that will not emit a new session hook. */
  spawnId?: string
  poolId: string
  fromAccount: MemberId
  /** Native folder digest, optionally followed by the account digest. */
  fromIdentity?: string
  resumeAt: number
  waitingSince: number
  hardLimit: boolean
  /** Work that consumed this continuation, even before a fresh wait timer. */
  continuedAt?: number
  handoffDir?: string
  noticeAt?: number
  /** The rotation's handoffs mark: `not-needed` = the pane had no open work,
   *  so resuming on the same account sends no prompt. */
  handoffs?: 'written' | 'none' | 'not-needed'
  mode: 'resume' | 'notify'
  paused?: boolean
  cycleKey?: string
  /** A completed notify-only or cancelled wait never schedules a prompt. */
  suppressed?: boolean
}

const HANDOFFS = new Set(['written', 'none', 'not-needed'])

/** Unscoped keys are legacy waits. Adoption requires a single matching
 *  pane and rewrites them with that pane's durable owner. */
export function poolWaitKey(entry: Pick<PoolWaitEntry, 'sessionId' | 'workspaceId' | 'paneOwner'>): string {
  return entry.paneOwner === undefined && entry.workspaceId === undefined
    ? entry.sessionId
    : JSON.stringify([entry.workspaceId ?? null, entry.paneOwner ?? null, entry.sessionId])
}

/** `sessions::is_uuid` in Rust: 8-4-4-4-12 hex, either case. */
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
/** `hook::MAX_MEDIA_PATH`, counted in UTF-8 bytes like Rust's `str::len`. */
const MAX_DIR_BYTES = 1024

/** Unicode Cf plus the line and paragraph separators: the exact ranges of
 *  Rust's `hook::is_format_char` (Unicode 15). Invisible, and some reorder
 *  the text around them (bidi overrides). */
const FORMAT_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x00ad, 0x00ad], [0x0600, 0x0605], [0x061c, 0x061c], [0x06dd, 0x06dd], [0x070f, 0x070f],
  [0x0890, 0x0891], [0x08e2, 0x08e2], [0x180e, 0x180e], [0x200b, 0x200f], [0x2028, 0x202e],
  [0x2060, 0x2064], [0x2066, 0x206f], [0xfeff, 0xfeff], [0xfff9, 0xfffb], [0x110bd, 0x110bd],
  [0x110cd, 0x110cd], [0x13430, 0x1343f], [0x1bca0, 0x1bca3], [0x1d173, 0x1d17a], [0xe0001, 0xe0001],
  [0xe0020, 0xe007f]
]

/** Rust `char::is_control` (Cc), a format character, or one of `"` `` ` `` `/`. */
function refusedChar(cp: number): boolean {
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return true
  if (cp === 0x22 || cp === 0x60 || cp === 0x2f) return true
  return FORMAT_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi)
}

/**
 * The dir ends up in a prompt typed into the agent, and localStorage is not
 * ours alone to trust: keep only what Rust could have built for THIS session.
 * Mirrors `hook::valid_wrap_up_dir` exactly (keep the two in step): a UUID
 * session; a bounded path exactly as given (no surrounding whitespace);
 * `X:\` drive form (rules out UNC, `\\?\`, `\\.\` and relative forms); no
 * control, format, quote, backtick or forward slash; no `..` segment; ending
 * in exactly `\handoffs\<sessionId>`. Anything else drops the dir, not the
 * wait.
 */
export function validHandoffDir(dir: string, sessionId: string): boolean {
  if (!UUID_RE.test(sessionId)) return false
  // Rust's `trim` and JS's differ only on U+0085 and U+FEFF, both refused below anyway.
  if (dir === '' || new TextEncoder().encode(dir).length > MAX_DIR_BYTES || dir.trim() !== dir) return false
  if (!/^[A-Za-z]:\\/.test(dir)) return false
  for (const ch of dir) if (refusedChar(ch.codePointAt(0) as number)) return false
  if (dir.split('\\').some((seg) => seg === '..')) return false
  return dir.endsWith(`\\handoffs\\${sessionId}`)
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
  if (o.fromIdentity !== undefined) {
    if (typeof o.fromIdentity !== 'string' || !/^[a-f0-9]{64}(?::[a-f0-9]{64})?$/.test(o.fromIdentity)) return undefined
    entry.fromIdentity = o.fromIdentity
  }
  if (typeof o.handoffDir === 'string' && validHandoffDir(o.handoffDir, o.sessionId)) entry.handoffDir = o.handoffDir
  for (const key of ['workspaceId', 'paneOwner', 'spawnId'] as const) {
    const value = o[key]
    if (value === undefined) continue
    if (typeof value !== 'string' || value.length === 0 || value.length > 256) return undefined
    entry[key] = value
  }
  if (num(o.noticeAt) && o.noticeAt > 0 && o.noticeAt <= o.waitingSince) entry.noticeAt = o.noticeAt
  if (o.continuedAt !== undefined) {
    if (!num(o.continuedAt) || o.continuedAt < 0) return undefined
    entry.continuedAt = o.continuedAt
  }
  if (typeof o.handoffs === 'string' && HANDOFFS.has(o.handoffs)) entry.handoffs = o.handoffs as PoolWaitEntry['handoffs']
  if (o.paused === true) entry.paused = true
  if (o.suppressed === true) entry.suppressed = true
  if (typeof o.cycleKey === 'string' && o.cycleKey.length <= 512) entry.cycleKey = o.cycleKey
  return entry
}

/** Tolerant: an invalid entry is dropped alone, a broken blob reads as empty. */
export function readPoolWaits(storage: PoolWaitStorage, now: number): Record<string, PoolWaitEntry> {
  return storedWaits(storage, now) ?? {}
}

/** I/O failure is different from an empty store. Never overwrite another
 * pane's wait or release a pending paste after an unsuccessful read. */
function storedWaits(storage: PoolWaitStorage, now: number): Record<string, PoolWaitEntry> | undefined {
  let raw: string | null
  try {
    raw = storage.getItem(POOL_WAITS_STORAGE_KEY)
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw ?? '{}')
  } catch {
    return {}
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
  const out: Record<string, PoolWaitEntry> = Object.create(null)
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const entry = validEntry(value)
    if (entry === undefined) continue
    const scoped = poolWaitKey(entry)
    if (key !== scoped && key !== entry.sessionId) continue
    if (now - entry.waitingSince > POOL_WAIT_MAX_AGE_MS) continue
    if (entry.suppressed && entry.resumeAt <= now) continue
    // Older session-keyed entries may already have the scope fields.
    // A newer scoped copy always wins over an older duplicate.
    if (key === scoped || !out[scoped]) out[scoped] = entry
  }
  return out
}

function write(storage: PoolWaitStorage, all: Record<string, PoolWaitEntry>): boolean {
  try {
    storage.setItem(POOL_WAITS_STORAGE_KEY, JSON.stringify(all))
    return true
  } catch {
    // Quota or a disabled storage: the wait still runs in memory.
    return false
  }
}

export function savePoolWait(storage: PoolWaitStorage, entry: PoolWaitEntry, now: number, previous?: string): boolean {
  const all = storedWaits(storage, now)
  if (!all) return false
  if (previous !== undefined) delete all[previous]
  return write(storage, { ...all, [poolWaitKey(entry)]: entry })
}

export function deletePoolWait(storage: PoolWaitStorage, key: string, now: number): boolean {
  const all = storedWaits(storage, now)
  if (!all) return false
  if (!(key in all)) return true
  delete all[key]
  return write(storage, all)
}
