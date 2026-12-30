import type { Hook, Register } from 'claude-code'

type Api = Parameters<Hook<'session.measure'>>[0]

/**
 * Swarmterm usage relay (SWA-123). Swarmterm loads this mod into every Claude
 * Code pane it starts (CLAUDE_CODE_PLUGIN_DIRS) and gives the pane its own
 * loopback URL (SWARMTERM_MCP_URL) and bearer (SWARMTERM_SESSION). Whenever
 * the session's rate-limit windows move, it sends them to the pane's
 * `GET /status` as `rl5/rl5r/rl7/rl7r` (percent, reset in epoch seconds), the
 * same query Swarmterm's status line sends. Every failure is swallowed; the
 * token never leaves the Authorization header.
 */

type Limit = { kind: string; percentUsed: number; resetsAt?: string }

/** `rl5=..&rl5r=..&rl7=..&rl7r=..`; empty when no known window is valid. */
export function usageQuery(limits: readonly Limit[]): string {
  const parts: string[] = []
  for (const [kind, key] of [['five_hour', 'rl5'], ['seven_day', 'rl7']] as const) {
    const w = limits.find(l => l.kind === kind)
    if (!w || !Number.isFinite(w.percentUsed) || w.percentUsed < 0 || w.percentUsed > 100) continue
    parts.push(`${key}=${w.percentUsed}`)
    const at = w.resetsAt === undefined ? NaN : Date.parse(w.resetsAt)
    if (Number.isFinite(at) && at > 0) parts.push(`${key}r=${Math.floor(at / 1000)}`)
  }
  return parts.join('&')
}

/** `http://127.0.0.1:1234/mcp` → `http://127.0.0.1:1234/status?<query>`; loopback only. */
export function statusUrl(mcpUrl: string | undefined, query: string): string | undefined {
  if (!mcpUrl || !query) return undefined
  let url: URL
  try { url = new URL(mcpUrl) } catch { return undefined }
  if (url.protocol !== 'http:' || url.username || url.password || (url.hostname !== '127.0.0.1' && url.hostname !== '[::1]')) return undefined
  return `${url.origin}/status?${query}`
}

/** Last query Swarmterm accepted; an unchanged reading is not sent again. */
let lastSent = ''
let sentAt = 0
let sequence = 0
let pending = Promise.resolve()

// A late startup snapshot must not overtake a measurement. Serialize
// deliveries, including the async environment reads, without blocking hooks.
function enqueue($: Api, limits: readonly Limit[]): void {
  sequence++
  pending = pending.then(() => send($, limits))
}

/** Send one reading to the pane's `/status`; never throws, never logs. */
async function send($: Api, limits: readonly Limit[]): Promise<void> {
  try {
    const query = usageQuery(limits)
    if (!query || (query === lastSent && Date.now() >= sentAt && Date.now() - sentAt < 1000)) return
    const url = statusUrl(await $.env.get('SWARMTERM_MCP_URL'), query)
    const token = await $.env.get('SWARMTERM_SESSION')
    if (!url || !token) return
    const res = await $.http.fetch(url, { headers: { Authorization: `Bearer ${token}` }, timeoutMs: 2000 })
    if (res.ok) { lastSent = query; sentAt = Date.now() }
  } catch {
    // Swarmterm gone or busy: the next movement tries again.
  }
}

/** Test hook: forget what was sent. */
export function resetSent(): void {
  lastSent = ''
  sequence++
  pending = Promise.resolve()
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const start = ++sequence
    const started = await next(e)
    void $.session.usage().then(u => { if (sequence === start) enqueue($, u.rateLimits) }).catch(() => undefined)
    return started
  })

  on('session.measure', ($, e, next) => {
    if (e.changed.includes('rateLimits')) enqueue($, e.rateLimits)
    return next(e)
  })
}
