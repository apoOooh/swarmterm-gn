import { collectLeaves, type LeafNode } from '@/lib/layout-tree'
import { resolvePaneTitle } from '@/lib/pane-title'
import { isValidSessionId } from '@/lib/resume-command'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { useAppStore } from '@/store/app-store'
import { useTerminalTitleStore } from '@/store/terminal-title-store'
import { remoteSessionTitles, type TitleTarget } from '@/tauri/remote-titles'
import { supported } from './protocol'

const MAX_BATCH = 64
const REFRESH_MS = 15_000
const GENERIC = /^(?:(?:openai )?codex(?: cli)?|claude(?:[ -]code)?|(?:windows )?powershell|pwsh|cmd(?:\.exe)?|terminal|queued|working|idle|ready|untitled|new (?:chat|session|conversation))(?: v?\d+(?:\.\d+)*)?[. …]*$/i

function titleText(raw: string | null | undefined) {
  return raw?.replace(/\s+/g, ' ').trim().replace(/^[\u2800-\u28ff◐-◓✳✻✶✽✢✦●]\s*/u, '')
}

/** Shared by live, saved and recent rows. Treat OSC text and CLI metadata
 * as untrusted. Never turn a shell cwd, a spinner or an ID into a chat name. */
export function inferredTitle(raw: string | null | undefined, t: TitleTarget): string | undefined {
  return displayTitle(titleText(raw), t)
}

function displayTitle(title: string | undefined, t: TitleTarget): string | undefined {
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

// Codex replaces its activity item with a blinking input alert and joins
// any remaining title fields with " | ". Null means a transient frame with
// no useful title. An actual OSC clear (undefined) still drops the binding.
function oscTitle(raw: string | undefined, target: TitleTarget) {
  const text = titleText(raw)
  if (!text || target.agentId !== 'codex') return text
  if (text === 'Action Required') return null
  const alert = /^\[ [!.] \] Action Required(?: \|(?: (.+))?)?$/.exec(text)
  if (!alert) return text
  const rest = alert[1]
  // Title fields are configurable. Keep the original text, including
  // embedded pipes, unless all that remains is e.g. "project | codex".
  if (!rest?.split(' | ').some(part => inferredTitle(part, target))) return null
  return inferredTitle(rest, target) ?? null
}

type Entry = { target: TitleTarget; checked: number; title?: string }
type Pane = Pick<LeafNode, 'agentId' | 'name' | 'sessionId' | 'accountId' | 'cwd' | 'resumeSessionId'>
let cache = new Map<string, Entry>()
let loading = false

export function clearTitles() {
  cache.clear()
}

function titleTarget(pane: Pane, workspaceCwd: string): TitleTarget {
  return {
    agentId: pane.agentId ?? 'terminal', accountId: pane.accountId,
    sessionId: pane.sessionId ?? pane.resumeSessionId ?? '', cwd: pane.cwd ?? workspaceCwd,
  }
}

// OSC belongs to a desktop conversation, independent of the connected peer
// or an explicit name hiding it. A spinner change is still the same title.
const live = new Map<string, { target: TitleTarget; title: string | null }>()
function bindTitle(id: string, raw: string, target: TitleTarget) {
  const prior = live.get(id)
  // A carried frame still has the previous provider's rendering and cwd.
  const frame = oscTitle(raw, prior?.target ?? target)
  // Even a project-only alert has an owner. Otherwise, after a folder
  // switch its next blink could pass the new folder's name filter.
  if (frame === null && !prior) {
    live.set(id, { target, title: null })
    return
  }
  const title = frame === null ? prior?.title : frame
  if (!title) return
  if (prior?.title === title) {
    const old = prior.target
    // The OSC can precede the initial session hook.
    if (old.accountId !== target.accountId || old.agentId !== target.agentId || old.cwd !== target.cwd ||
      (old.sessionId && old.sessionId !== target.sessionId)) return
    if (old.sessionId === target.sessionId) return title
  }
  live.set(id, { target, title })
  return title
}

// Bind any as-yet-unseen title to the pre-transition layout. This also covers
// a session switch before the first poll or while the phone is disconnected.
useAppStore.subscribe((next, prev) => {
  if (next.workspaces === prev.workspaces) return
  const { titles } = useTerminalTitleStore.getState()
  for (const [i, w] of prev.workspaces.entries()) {
    const current = next.workspaces[i]
    if (w.layout === current?.layout && w.cwd === current.cwd) continue
    for (const pane of collectLeaves(w.layout)) {
      const raw = titles[pane.terminalId]
      if (raw) bindTitle(pane.terminalId, raw, titleTarget(pane, w.cwd))
    }
  }
})

useTerminalTitleStore.subscribe((next, prev) => {
  for (const [id, bound] of live) {
    if (next.titles[id] === prev.titles[id]) continue
    const title = oscTitle(next.titles[id], bound.target)
    if (title !== null && title !== bound.title) live.delete(id)
  }
})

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
  function label(
    pane: Pane,
    workspaceCwd: string,
    position: number | string,
    terminal?: { id: string; raw?: string },
  ) {
    const { name, agentId } = pane
    const fallback = (agentId || 'Shell') + ' · ' + position
    if (name?.trim()) return resolvePaneTitle(agentId ?? 'terminal', undefined, name)
    if (!supported(agentId)) return fallback
    const target = titleTarget(pane, workspaceCwd)
    if (terminal?.raw) {
      const title = displayTitle(bindTitle(terminal.id, terminal.raw, target), target)
      if (title) return resolvePaneTitle(agentId, title)
    }
    if (!target.cwd || !isValidSessionId(agentId, target.sessionId)) return fallback
    const key = JSON.stringify(target)
    const entry: Entry = cache.get(key) ?? next.get(key) ?? { target, checked: -Infinity }
    next.set(key, entry)
    return entry.title ?? fallback
  }

  function finish() {
    cache = next
    if (loading) return
    const now = Date.now()
    const batch = [...cache.values()].filter(e => now - e.checked >= REFRESH_MS)
      .sort((a, b) => a.checked - b.checked).slice(0, MAX_BATCH)
    if (batch.length) void refresh(batch)
  }
  return { label, finish }
}
