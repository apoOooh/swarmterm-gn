/**
 * Pure logic for the composer's "Resume sessions" list. The backend returns
 * raw per-store rows; everything user-facing (ordering, filtering, distrust of
 * ids from foreign stores) is decided here so it can be unit-tested.
 */
import { isValidSessionId } from '@/lib/resume-command'
import { collectLeaves, type LeafNode } from '@/lib/layout-tree'
import type { Workspace } from '@/store/app-store'
import {
  TEMPLATES,
  isTemplateAvailable,
  templateById,
  type AgentAvailabilityMap
} from '@/lib/templates'

/** One resumable session as reported by `list_agent_sessions`. */
export interface AgentSessionEntry {
  agentId: string
  accountId?: string
  /** All profiles that share this history. Null denotes Default. */
  sharedAccounts?: (string | null)[]
  ownerUnknown?: boolean
  historyId?: string
  revision?: string
  sessionId: string
  title: string
  cwd: string
  updatedAtMs: number
}

/** Stable identity for React keys and the ticked-set. */
export function sessionKey(e: AgentSessionEntry): string {
  return `${e.agentId}:${e.sessionId}${e.accountId ? `:${e.accountId}` : ''}`
}

/** Match the live session first. A pane may have used /resume since launch. */
export function openSessions(workspaces: readonly Workspace[]): Map<string, LeafNode[]> {
  const open = new Map<string, LeafNode[]>()
  for (const w of workspaces) {
    for (const p of collectLeaves(w.layout)) {
      const id = p.sessionId ?? p.resumeSessionId
      if (p.agentId && id) {
        const key = p.agentId + ':' + id
        open.set(key, [...(open.get(key) ?? []), p])
      }
    }
  }
  return open
}

export function openSessionKey(e: AgentSessionEntry): string {
  return e.agentId + ':' + e.sessionId
}

export function matchingTerminal(e: AgentSessionEntry, open: ReturnType<typeof openSessions>): string | undefined {
  const members = e.sharedAccounts ?? [e.accountId ?? null]
  return open.get(openSessionKey(e))?.find(p =>
    !p.unverifiedSession && members.includes(p.accountId ?? null))?.terminalId
}

/** Composer filter — 'all' or one agent template id. */
export type SessionFilter = 'all' | string

/** Tab order is fixed and always fully rendered; zero-count tabs disable
 *  in the UI rather than disappear, so the set of agents is legible. Derived
 *  from the catalog: an agent gets a tab exactly when a backend store scanner
 *  exists for it (sessionScanner tag). */
export const SESSION_FILTER_TABS: readonly string[] = [
  'all',
  ...TEMPLATES.filter((t) => t.sessionScanner !== undefined).map((t) => t.id)
]

/** Session rows shown before the expander opens. */
export const VISIBLE_SESSION_ROWS = 6

export function filterSessions(
  sessions: AgentSessionEntry[],
  filter: SessionFilter,
  account = 'all'
): AgentSessionEntry[] {
  const wanted = account === 'default' ? null : account
  return sessions.filter(e => (filter === 'all' || e.agentId === filter) &&
    (account === 'all' || (e.accountId ?? null) === wanted || e.sharedAccounts?.includes(wanted)))
}

/** Title search for the all-sessions dialog — substring, case-insensitive.
 *  Composes with `filterSessions` (the rail narrows by agent, this narrows
 *  by text); a blank query is "no filter", matching an empty input. */
export function searchSessions(
  sessions: AgentSessionEntry[],
  query: string
): AgentSessionEntry[] {
  const q = query.trim().toLowerCase()
  if (q === '') return sessions
  return sessions.filter((e) => e.title.toLowerCase().includes(q))
}

/** Row counts per tab id (`all` = total). Agents absent from the list are
 *  present with 0 — the UI needs the key to render a disabled tab. */
export function sessionTabCounts(sessions: AgentSessionEntry[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const tab of SESSION_FILTER_TABS) counts[tab] = 0
  counts.all = sessions.length
  for (const e of sessions) counts[e.agentId] = (counts[e.agentId] ?? 0) + 1
  return counts
}

/**
 * Filter (installed CLI, known template, valid id), dedupe, sort newest-
 * first. Invalid ids are dropped here — not at render time — so nothing
 * downstream ever handles an id that could not be resumed. No cap anywhere:
 * the stores return everything (entries are ~200 bytes) and visibility is a
 * view concern — the inline list slices, the dialog scrolls and searches.
 */
export function mergeSessions(
  entries: AgentSessionEntry[],
  availability: AgentAvailabilityMap
): AgentSessionEntry[] {
  const seen = new Set<string>()
  return entries
    .filter((e) => {
      const template = templateById(e.agentId)
      if (template.id !== e.agentId) return false // unknown agent fell back to default
      if (!isTemplateAvailable(template, availability)) return false
      return isValidSessionId(e.agentId, e.sessionId)
    })
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    .filter((e) => {
      // Duplicate ids can arrive from a store that writes one file per resume of the same conversation; keys must be unique for React and for the tick set.
      const key = sessionKey(e)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
}

/** Coarse relative time — clock skew and store garbage clamp to "just now". */
export function sessionTimeLabel(updatedAtMs: number, nowMs: number): string {
  const delta = Math.max(0, nowMs - updatedAtMs)
  const minutes = Math.floor(delta / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}
