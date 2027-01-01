import { collectLeaves, type LeafNode } from '@/lib/layout-tree'
import { isValidSessionId } from '@/lib/resume-command'
import { transferResume } from '@/lib/resume-transfer'
import { useAppStore, type Workspace } from '@/store/app-store'
import { listResumeCatalog, verifyResumeCopy, verifyResumeSession, type ResumeEntry, type ResumeListing, type ResumeProfile } from '@/tauri/sessions'
import { random, valid } from './channel'
import { detachedConflicts, type DetachedConflict } from './detached'
import { launchOptions, resolveLaunch } from './launch'
import { fail, MAX_RESUME_SEARCH, supported, type Recent, type Request, type Response, type ResumeQuery } from './protocol'
import { inferredTitle } from './titles'

export type PaneGeneration = (w: Workspace, pane: LeafNode) => string
type Copy = ResumeProfile & { sessionId: string; revision: string }
export type ResumeSelection = Copy & {
  historyId: string
  copies: Map<string, Copy>
  owner?: string
}
type Group = {
  agent: string
  historyId: string
  name: string
  search: string
  updatedAtMs: number
  owners: Set<string>
  copies: Map<string, Copy>
}

const PAGE_SIZE = 40
const fold = (s: string) => s.normalize('NFKC').toLowerCase().trim()

/** Use exactly the profiles the phone may launch, never a caller's ID or
 *  config directory. A handle changes even if the same ID is re-added. */
export function resumeProfiles() {
  const profiles = new Map<string, ResumeProfile>()
  for (const { agent, accounts } of launchOptions()) {
    for (const { id } of accounts) {
      const { profile } = resolveLaunch(agent, id)
      profiles.set(id, { agentId: agent, accountId: profile?.accountId })
    }
  }
  return profiles
}

function filterKey(q: ResumeQuery, profiles: Map<string, ResumeProfile>) {
  if (!q || typeof q !== 'object' || Array.isArray(q) ||
      Object.keys(q).some(k => !['agent', 'account', 'search', 'cursor', 'refresh'].includes(k)) ||
      (q.refresh !== undefined && (q.refresh !== true || q.cursor !== undefined)) ||
      (q.cursor !== undefined && !valid(q.cursor)) || (q.agent !== undefined && !supported(q.agent)) ||
      (q.account !== undefined && (!profiles.has(q.account) || (q.agent && profiles.get(q.account)?.agentId !== q.agent))) ||
      (q.search !== undefined && (typeof q.search !== 'string' || q.search.length > MAX_RESUME_SEARCH ||
        /[\p{Cc}\p{Cs}]/u.test(q.search)))) fail()
  return JSON.stringify([q.agent, q.account, fold(q.search ?? '')])
}

function paneFor(selection: ResumeSelection, generation: PaneGeneration): Recent['open'] {
  for (const workspace of useAppStore.getState().workspaces) {
    for (const pane of collectLeaves(workspace.layout)) {
      if (pane.agentId !== selection.agentId || pane.unverifiedSession ||
          (pane.sessionId ?? pane.resumeSessionId) !== selection.sessionId ||
          ![...selection.copies.values()].some(copy => copy.accountId === pane.accountId)) continue
      try {
        return { workspaceId: workspace.id, paneId: pane.id, generation: generation(workspace, pane) }
      } catch { /* retiring or between spawns */ }
    }
  }
}

const omissionLabels = {
  oversized: 'too large to verify',
  unverified: 'folder or history could not be verified',
  unavailable: 'unreadable',
  limit: 'scan limit reached',
} as const

/** A bounded native page adds only validated titles, file identities and
 *  launch bindings. Filtering never scans transcript text. Opaque page
 *  handles are one-use and do not extend the enclosing catalog's lifetime. */
export class ResumeCatalog {
  private groups = new Map<string, Group>()
  private omissions = new Map<keyof typeof omissionLabels, number>()
  private nativeCursor?: string
  private scanned = 0
  private skipped = 0
  private complete = false
  private query?: string
  private cursor?: string
  private emitted = new Set<Group>()
  private ids = new Map<Group, string>()
  private request = 0

  constructor(readonly folder: string, readonly profiles: Map<string, ResumeProfile>) {}

  private omit(reason: ResumeListing['omitted'][number]['reason']) {
    this.skipped++
    this.omissions.set(reason, (this.omissions.get(reason) ?? 0) + 1)
  }

  private index(row: ResumeEntry) {
    const { agentId, sessionId, historyId, updatedAtMs, revision } = row
    if (!supported(agentId) || !isValidSessionId(agentId, sessionId) || !historyId || !revision ||
        !Number.isSafeInteger(updatedAtMs) || updatedAtMs < 0 || !row.accountIds.length) return this.omit('unverified')
    const members = [...this.profiles].filter(([, p]) => p.agentId === agentId && row.accountIds.includes(p.accountId ?? null))
    if (members.length !== row.accountIds.length) return this.omit('unverified')
    const key = JSON.stringify([agentId, sessionId, historyId])
    let group = this.groups.get(key)
    if (!group) {
      const title = inferredTitle(row.title, { agentId, sessionId, cwd: this.folder })
      const text = fold(title ?? '')
      const name = title && ![...this.profiles.values()].some(p => p.accountId && text.includes(fold(p.accountId)))
        ? title : agentId
      group = { agent: agentId, name, search: fold(name), updatedAtMs, historyId, owners: new Set(), copies: new Map() }
      this.groups.set(key, group)
    }
    group.updatedAtMs = Math.max(group.updatedAtMs, updatedAtMs)
    for (const [handle, profile] of members) {
      group.copies.set(handle, { ...profile, sessionId, revision })
      if (row.ownerAccountId === (profile.accountId ?? null)) group.owners.add(handle)
    }
    // A copy in another store can arrive later. Update the same visible row.
    this.emitted.delete(group)
  }

  private matches(q: ResumeQuery) {
    const search = fold(q.search ?? '')
    return [...this.groups.values()].filter(g => !this.emitted.has(g) &&
      (!q.account || g.copies.has(q.account)) && (!q.agent || g.agent === q.agent) &&
      (!search || g.search.includes(search)))
  }

  async list(id: string, q: ResumeQuery, guard: () => void, seen: Set<string>, generation: PaneGeneration,
    targets: Map<string, ResumeProfile & { sessionId: string }>): Promise<Response> {
    const key = filterKey(q, this.profiles)
    if (q.cursor) {
      if (this.query !== key || this.cursor !== q.cursor) fail()
    } else {
      this.query = key
      this.emitted.clear()
      this.ids.clear()
      targets.clear()
    }
    this.cursor = undefined
    const request = ++this.request
    const check = () => {
      guard()
      if (request !== this.request) fail()
    }
    // Reduce round trips during a sparse search. Yield on any match, after
    // one second, or after three bounded native reads, whichever comes first.
    const start = Date.now()
    let all = this.matches(q)
    for (let n = 0; n < 3 && !this.complete && all.length < PAGE_SIZE; n++) {
      const page = await listResumeCatalog(this.folder, [...this.profiles.values()], this.nativeCursor, true)
      check()
      if (page.cursor !== undefined && (!page.cursor || page.cursor === this.nativeCursor)) fail()
      this.nativeCursor = page.cursor
      this.complete = !this.nativeCursor
      this.scanned += page.sessions.length + page.omitted.length
      for (const omitted of page.omitted) this.omit(omitted.reason)
      for (const row of page.sessions) this.index(row)
      all = this.matches(q)
      if (all.length || Date.now() - start >= 1000) break
    }
    const conflicts = await detachedConflicts()
    check()
    // Native pages are newest first with a stable tie break. Stable sort
    // preserves that order for equal timestamps across physical stores.
    all.sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    const recent = all.slice(0, PAGE_SIZE).map(group => {
      this.emitted.add(group)
      const handle = this.ids.get(group) ?? random()
      this.ids.set(group, handle)
      const { row, target } = describeGroup(handle, group, seen, conflicts, this.folder, generation)
      if (target) targets.set(row.id, target)
      else targets.delete(row.id)
      return row
    })
    if (!this.complete || all.length > PAGE_SIZE) this.cursor = random()
    const note = [...this.omissions].map(([reason, count]) => count + ' ' + omissionLabels[reason]).join(' · ')
    return { id, recent, resumeProgress: { scanned: this.scanned, skipped: this.skipped, complete: !this.cursor, cursor: this.cursor },
      ...(note && { note: 'Skipped ' + note + '. Check these sessions on your PC.' }) }
  }
}

function describeGroup(id: string, g: Group, seen: Set<string>, conflicts: DetachedConflict, folder: string, generation: PaneGeneration) {
  const accounts = [...g.copies.keys()]
  const owner = g.owners.size === 1 ? [...g.owners][0] : undefined
  const source = g.copies.get(owner ?? accounts[0])!
  const target: ResumeSelection = { ...source, historyId: g.historyId, copies: new Map(g.copies), owner }
  const row: Recent = { id, name: g.name, agent: source.agentId, updatedAtMs: g.updatedAtMs,
    accounts, account: owner, shared: accounts.length > 1, transferable: owner !== undefined }
  if (seen.has(source.sessionId)) {
    row.open = paneFor(target, generation)
    if (!row.open) row.unavailable = 'Open or changed on your PC. Refresh to check again.'
  } else if (conflicts(source.sessionId, source.agentId, folder)) {
    row.unavailable = 'Reconnect the detached pane on your PC first.'
  } else return { row, target }
  return { row }
}

/** Recheck both the selected history and the current destination. A
 *  transfer has to commit under the same authorization as the split. */
export async function prepareResume(folder: string, item: ResumeSelection, q: Request, check: () => void) {
  const { agentId, sessionId, owner, copies } = item
  if (q.agent !== agentId || !q.account || (owner !== q.account && q.confirmed !== true)) fail()
  const destination = (resolveLaunch(q.agent, q.account).profile ?? fail()).accountId
  const copy = copies.get(q.account)
  if (!copy && !owner) fail()
  const origin = copy ?? item
  const detached = async () => {
    const conflicts = await detachedConflicts()
    check()
    if (conflicts(sessionId, agentId, folder)) fail()
  }
  check()
  if (!await verifyResumeSession(folder, agentId, sessionId, origin.accountId, origin.revision, true)) fail()
  check()
  if (!copy) {
    await detached()
    const source = { agentId, sessionId, accountId: item.accountId, revision: item.revision }
    if (!await transferResume(folder, source, destination, () => { check(); return true })) fail()
    check()
    if (!await verifyResumeCopy(folder, agentId, sessionId, destination, item.historyId, true)) fail()
  }
  await detached()
  return { agentId, sessionId, accountId: destination }
}
