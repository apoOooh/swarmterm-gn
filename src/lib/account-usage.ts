/**
 * Subscription usage per account profile (SWA-37).
 *
 * One structured source is Claude Code's status-line payload
 * (`rate_limits.five_hour` / `seven_day`), relayed by Rust as `agent:usage`
 * (`src-tauri/src/mcp/rate_limits.rs`). Usage belongs to the ACCOUNT, not to
 * the pane, so samples are keyed by the pane's account profile: any Claude pane
 * on that profile refreshes it, and the handoff can show the target account's
 * number even when no pane of it is open right now (with its age). Pooled
 * Claude profiles are also polled live (SWA-123, `lib/pool-usage-poll.ts`);
 * Codex samples come from its rollout files (`get_account_status`).
 */

export interface UsageWindow {
  pct: number
  /** Original observation when a partial update retained this window. */
  sampledAt?: number
  /** Anchor for consecutive reports with no known reset. */
  cycleAt?: number
  source?: 'pane' | 'provider' | 'codex'
  /** Epoch seconds; absent when Claude Code did not report it. */
  resetsAt?: number | null
}

export interface AccountUsage {
  fiveHour?: UsageWindow | null
  sevenDay?: UsageWindow | null
  /** When the sample was taken (ms). */
  at: number
  source?: 'pane' | 'provider' | 'codex'
  /** Non-secret local profile fingerprint. */
  identity?: string
}

/** Store key for an account profile; `undefined` = the agent's default profile. */
export function accountUsageKey(agentId: string, accountId: string | undefined): string {
  return `${agentId}:${accountId ?? ''}`
}

type WindowName = 'fiveHour' | 'sevenDay'
const WINDOW_MS = { fiveHour: 5 * 3600_000, sevenDay: 7 * 86400_000 }

/** A missed reset is evidence of free capacity only when the reset was
 * credible. Never infer a zero percentage from a missing timestamp. */
export function usageWindow(sample: AccountUsage | undefined, name: WindowName, now: number): UsageWindow | undefined {
  const w = sample?.[name]
  if (!sample || !w || !Number.isFinite(w.pct) || w.pct < 0 || w.pct > 100) return
  const at = w.sampledAt ?? sample.at
  if (!Number.isSafeInteger(sample.at) || !Number.isSafeInteger(at) || at < 0 || at > sample.at || sample.at > now) return
  if (w.cycleAt != null && (!Number.isSafeInteger(w.cycleAt) || w.cycleAt < 0 || w.cycleAt > at)) return
  const duration = WINDOW_MS[name]
  if (w.resetsAt != null) {
    const reset = w.resetsAt * 1000
    if (!Number.isSafeInteger(w.resetsAt) || reset <= 0 || reset > at + duration + 60_000 || reset < at - 60_000) return
    // Keep an expired reset through the following window for consistent
    // availability across restarts. It is never shown as current usage.
    if (now >= reset + duration) return
  } else if (now >= at + duration) return
  return w
}

/** Merge partial readings without giving an omitted value a new timestamp. */
export function applyUsageSample(prev: AccountUsage | undefined, next: AccountUsage, now = Date.now()): AccountUsage | undefined {
  if (!Number.isSafeInteger(next.at) || next.at < 0 || next.at > now) return prev
  if (prev && (prev.at > now || (prev.identity && next.identity && prev.identity !== next.identity))) prev = undefined
  const latest = prev && prev.at > next.at ? prev : next
  let accepted = false
  const merge = (name: WindowName): UsageWindow | undefined => {
    const old = usageWindow(prev, name, latest.at)
    const w = usageWindow(next, name, latest.at)
    const oldAt = old?.sampledAt ?? prev?.at
    const at = w?.sampledAt ?? next.at
    if (!w || (old && oldAt !== undefined && oldAt >= at)) {
      return old && { ...old, sampledAt: oldAt, source: old.source ?? prev?.source }
    }
    accepted = true
    const result = latest === next ? w : { ...w, sampledAt: at, source: w.source ?? next.source }
    if (w.resetsAt != null) return result
    if (old?.resetsAt && old.resetsAt * 1000 > at) return { ...result, resetsAt: old.resetsAt }
    if (old && old.resetsAt == null && oldAt !== undefined) {
      const cycleAt = old.cycleAt ?? oldAt
      if (at - cycleAt < WINDOW_MS[name]) return { ...result, cycleAt }
    }
    return result
  }
  const fiveHour = merge('fiveHour')
  const sevenDay = merge('sevenDay')
  return accepted ? { ...latest, fiveHour, sevenDay, identity: next.identity ?? prev?.identity } : prev
}

export interface UsageView {
  known: boolean
  text: string
  checkedAt: number
}

function resetText(resetsAt: number | null | undefined): string {
  if (!resetsAt) return ''
  return `, resets ${new Date(resetsAt * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
}

export function describeUsage(sample: AccountUsage | undefined, now: number): UsageView {
  const live = sample && dropExpiredWindows(sample, now)
  const five = live?.fiveHour
  const seven = live?.sevenDay
  if (!sample || (!five && !seven)) return { known: false, text: 'Usage unknown', checkedAt: now }
  const parts: string[] = []
  if (five) parts.push(`5h ${Math.round(five.pct)}%${resetText(five.resetsAt)}`)
  if (seven) parts.push(`7d ${Math.round(seven.pct)}%`)
  const sources = [five, seven].filter(Boolean).map(w => w?.source ?? sample.source)
  const source = [...new Set(sources.map(s => s === 'provider' ? 'Claude usage API' : s === 'codex' ? 'Codex session' : s === 'pane' ? 'Claude Code pane' : 'saved reading'))].join(' + ')
  return { known: true, text: `Usage ${parts.join(' · ')} (${source})`, checkedAt: Math.min(five?.sampledAt ?? sample.at, seven?.sampledAt ?? sample.at) }
}

/**
 * A window whose reset has passed says nothing about the account any more —
 * the real number restarted near 0 — so it is dropped rather than shown stale.
 * `nowMs` is wall-clock ms; `resetsAt` is epoch seconds.
 */
export function dropExpiredWindows(sample: AccountUsage, nowMs: number): AccountUsage | undefined {
  const live = (name: WindowName): UsageWindow | undefined => {
    const w = usageWindow(sample, name, nowMs)
    return w && (!w.resetsAt || w.resetsAt * 1000 > nowMs) ? w : undefined
  }
  const fiveHour = live('fiveHour')
  const sevenDay = live('sevenDay')
  return fiveHour || sevenDay ? { ...sample, fiveHour, sevenDay } : undefined
}

export const USAGE_STORAGE_KEY = 'swarmterm.accountUsage'

/**
 * Last samples survive a restart: Claude only reports usage while one of its
 * panes renders the status line, so without this every launch starts at `—`.
 * A non-secret profile fingerprint ties samples to the login.
 */
export function readStoredUsage(storage: Storage, nowMs: number): Record<string, AccountUsage> {
  let raw: unknown
  try { raw = JSON.parse(storage.getItem(USAGE_STORAGE_KEY) ?? '{}') } catch { return {} }
  if (!raw || typeof raw !== 'object') return {}
  const out: Record<string, AccountUsage> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const s = value as AccountUsage | null
    if (!s || typeof s !== 'object' || !Number.isFinite(s.at)) continue
    const fiveHour = usageWindow(s, 'fiveHour', nowMs)
    const sevenDay = usageWindow(s, 'sevenDay', nowMs)
    if (fiveHour || sevenDay) {
      const identity = typeof s.identity === 'string' && /^[a-f0-9]{64}(:[a-f0-9]{64})?$/.test(s.identity) ? s.identity : undefined
      // A legacy reading has no proof that its profile still belongs to
      // the same login. Wait for a new observation before using it.
      if (!identity) continue
      const source = s.source === 'pane' || s.source === 'provider' || s.source === 'codex' ? s.source : undefined
      out[key] = { at: s.at, fiveHour, sevenDay, identity, source }
    }
  }
  return out
}

export function storeUsage(storage: Storage, byAccount: Record<string, AccountUsage>): void {
  try { storage.setItem(USAGE_STORAGE_KEY, JSON.stringify(byAccount)) } catch { /* quota/private mode: memory only */ }
}

const FRESH_MS = 5 * 60_000

/** Short age label for a sample, `undefined` while it is still fresh. */
export function usageAge(atMs: number, nowMs: number): string | undefined {
  const min = Math.floor((nowMs - atMs) / 60_000)
  if (nowMs - atMs < FRESH_MS) return undefined
  if (min < 60) return `${min} min ago`
  const h = Math.floor(min / 60)
  return h < 24 ? `${h} h ago` : `${Math.floor(h / 24)} d ago`
}
