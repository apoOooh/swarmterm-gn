import type { LeafNode } from '@/lib/layout-tree'
import { resolvePaneTitle } from '@/lib/pane-title'
import { isValidSessionId } from '@/lib/resume-command'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { remoteSessionTitles, type TitleTarget } from '@/tauri/remote-titles'
import { supported } from './protocol'

const MAX_BATCH = 64
const REFRESH_MS = 15_000
const GENERIC = /^(?:(?:openai )?codex(?: cli)?|claude(?:[ -]code)?|(?:windows )?powershell|pwsh|cmd(?:\.exe)?|terminal|queued|working|idle|ready|untitled|new (?:chat|session|conversation))(?: v?\d+(?:\.\d+)*)?[. …]*$/i

/** Shared by live, saved and recent rows. Treat OSC text and CLI metadata
 * as untrusted. Never turn a shell cwd, a spinner or an ID into a chat name. */
export function inferredTitle(raw: string | null | undefined, t: TitleTarget): string | undefined {
  const title = raw?.replace(/\s+/g, ' ').trim().replace(/^[\u2800-\u28ff◐-◓✳✻✶✽✢✦●]\s*/u, '')
  if (!title || GENERIC.test(title) || title.startsWith('<')) return
  const text = title.normalize('NFKC').toLowerCase()
  if (/[\p{Cc}\p{Cf}\p{Cs}\\]|(?:^|[\s("'=~])\/|[a-z]:\/|\S+@\S+|[a-f0-9]{8}-[a-f0-9]{4}-/u.test(text)) return
  if (/^(?:(?:codex|claude(?: code)?)\s*[-–·:|]\s*)?[a-f0-9]{8,}$/.test(text)) return
  const cwd = t.cwd?.replace(/[\\/]+$/, '')
  if ([cwd, t.accountId, t.sessionId.slice(0, 8)].some(s => s && text.includes(s.normalize('NFKC').toLowerCase()))) return
  const folder = cwd?.split(/[\\/]/).pop()?.toLowerCase()
  if (folder && text.replace(/^(?:codex|claude(?: code)?)\s*[-–·:|]\s*/i, '') === folder) return
  return Array.from(title).slice(0, 160).join('')
}

type Entry = { target: TitleTarget; checked: number; title?: string }
type Live = { target: TitleTarget; title: string; stale: boolean }
let cache = new Map<string, Entry>()
let live = new Map<string, Live>()
let loading = false

export function clearTitles() {
  cache.clear()
  live.clear()
}

useAgentAccountsStore.subscribe((next, prev) => {
  if (next.accounts !== prev.accounts || next.error !== prev.error) cache.clear()
})

async function refresh(batch: Entry[]) {
  loading = true
  try {
    const names = await remoteSessionTitles(batch.map(e => e.target))
    for (const [i, entry] of batch.entries()) entry.title = inferredTitle(names[i], entry.target)
  } catch {
    // Metadata is optional. A failed lookup must not break the watch.
    for (const entry of batch) entry.title = undefined
  } finally {
    const now = Date.now()
    for (const entry of batch) entry.checked = now
    loading = false
  }
}

/** An inventory is synchronous. The watch picks up a resolved or renamed
 * title on its next tick. Keep only the current inventory's entries, so a
 * late answer after replacement or disconnect writes to a detached object. */
export function inventoryTitles() {
  const next = new Map<string, Entry>()
  const seen = new Map<string, Live>()
  function label(
    pane: Pick<LeafNode, 'agentId' | 'name' | 'sessionId' | 'accountId' | 'cwd' | 'resumeSessionId'>,
    workspaceCwd: string,
    position: number | string,
    terminal?: { id: string; raw?: string },
  ) {
    const { name, agentId, accountId } = pane
    const fallback = (agentId || 'Shell') + ' · ' + position
    if (name?.trim()) return resolvePaneTitle(agentId ?? 'terminal', undefined, name)
    if (!supported(agentId)) return fallback
    const sessionId = pane.sessionId ?? pane.resumeSessionId ?? ''
    const target = { agentId, accountId, sessionId, cwd: pane.cwd ?? workspaceCwd }
    const title = inferredTitle(terminal?.raw, target)
    if (terminal && title) {
      // OSC can precede the initial session hook. Subsequent session changes
      // on that same PTY must not inherit the previous conversation's label.
      const prior = live.get(terminal.id)
      const stale = prior?.title === title && (prior.stale ||
        prior.target.accountId !== accountId || prior.target.agentId !== agentId ||
        prior.target.cwd !== target.cwd || (!!prior.target.sessionId && prior.target.sessionId !== sessionId))
      seen.set(terminal.id, { target, title, stale })
      if (!stale) return resolvePaneTitle(agentId, title)
    }
    if (!target.cwd || !isValidSessionId(agentId, sessionId)) return fallback
    const key = JSON.stringify(target)
    const entry: Entry = cache.get(key) ?? next.get(key) ?? { target, checked: -Infinity }
    next.set(key, entry)
    return entry.title ?? fallback
  }

  function finish() {
    cache = next
    live = seen
    if (loading) return
    const now = Date.now()
    const batch = [...cache.values()].filter(e => now - e.checked >= REFRESH_MS)
      .sort((a, b) => a.checked - b.checked).slice(0, MAX_BATCH)
    if (batch.length) void refresh(batch)
  }
  return { label, finish }
}
