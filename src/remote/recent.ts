import { isValidSessionId } from '@/lib/resume-command'
import { collectLeaves } from '@/lib/layout-tree'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { useAgentAvailabilityStore } from '@/store/agent-availability-store'
import { useAppStore, type Workspace } from '@/store/app-store'
import { remoteRecentSessions, remoteRecentThread, remoteRecentToolDetail, type RecentSession } from '@/tauri/remote'
import { random, valid as validCursor } from './channel'
import { detachedConflicts, type DetachedConflict } from './detached'
import { recentAccount } from './launch'
import { profileDirectory } from './profile'
import { prepareResume, ResumeCatalog, resumeProfiles, type PaneGeneration, type ResumeSelection } from './resume-catalog'
import { inferredTitle } from './titles'
import { DETAIL_UNAVAILABLE } from './tool-detail'
import {
  fail,
  MAX_WORKSPACES,
  RECENT_SCAN_INTERVAL_MS,
  RECENT_TTL_MS,
  supported,
  type Recent,
  type ResumeQuery,
  type Request,
  type Response,
} from './protocol'

const app = useAppStore.getState
const MAX_PROFILES = 4
const MAX_RESULTS = 40
const MAX_READS = 60

type Profile = { agentId: string; accountId?: string }
type ProfileSession = RecentSession & { profile: Profile }
type RecentTarget = (Profile & { sessionId: string; revision?: never }) | ResumeSelection
type Preview = { recentId: string; target: RecentTarget; older?: string }
export type ResumeDestination = { paneId: string; generation: string; action: string }
type RecentScope = {
  index?: ResumeCatalog
  issued?: boolean
  destination?: ResumeDestination
  workspaceId: string
  cwd: string
  membership: string
  expires: number
  reads: number
  handles: Map<string, RecentTarget>
  scanning?: Set<string>
  preview?: Preview
  readingTool?: boolean
}

// There is only one authenticated peer. Drop its entire catalog on peer
// replacement, including any scan still waiting for a native response.
let catalog: RecentScope | undefined
let nextScan = 0
export function clearRecent() {
  catalog = undefined
}
function recentSource(workspaces: readonly Workspace[], workspaceId: string, destination?: ResumeDestination, allProfiles = false) {
  const w = workspaces.find((item) => item.id === workspaceId)
  if (!w?.cwd) return
  if (allProfiles) {
    const profiles = resumeProfiles()
    return { cwd: w.cwd, profiles, membership: JSON.stringify([...profiles]) }
  }
  const profiles = new Map<string, Profile>()
  const leaves = collectLeaves(w.layout)
  const pane = destination && leaves.find(p => p.id === destination.paneId)
  if (destination && !pane) return
  for (const p of pane ? [pane] : leaves) {
    if (!p.agentId || !supported(p.agentId)) continue
    const profile = { agentId: p.agentId, accountId: p.accountId }
    // Profile IDs survive edits. A different store behind the same ID is
    // a membership change, even if it is switched back during native IPC.
    const config = profileDirectory(p.agentId, p.accountId)
    profiles.set(JSON.stringify([profile, config]), profile)
  }
  return { cwd: pane?.cwd ?? w.cwd, profiles, membership: JSON.stringify([...profiles.keys()].sort()) }
}

function refreshRecent(scope: RecentScope, workspaces: readonly Workspace[]) {
  const source = recentSource(workspaces, scope.workspaceId, scope.destination, !!scope.index)
  if (source?.cwd !== scope.cwd || source.membership !== scope.membership) {
    clearRecent()
    return
  }
  // An open preview can outlive the catalog. Retire *all* open/resume
  // handles on expiry, including the preview's own handle.
  if (Date.now() >= scope.expires) {
    scope.handles.clear()
    if (!scope.preview) return clearRecent()
  }
  // An open then close between IPC calls must not make an old handle valid again.
  // An incremental index must also remember activity during earlier pages.
  const excluded = scope.scanning ?? new Set<string>()
  for (const w of workspaces) {
    for (const p of collectLeaves(w.layout)) {
      if (p.sessionId) excluded.add(p.sessionId)
      if (p.resumeSessionId) excluded.add(p.resumeSessionId)
    }
  }
  for (const [id, target] of scope.handles) {
    if (excluded.has(target.sessionId)) scope.handles.delete(id)
  }
  if (scope.preview && excluded.has(scope.preview.target.sessionId)) delete scope.preview
}
useAppStore.subscribe((next, prev) => {
  if (catalog && next.workspaces !== prev.workspaces) refreshRecent(catalog, next.workspaces)
})
useAgentAccountsStore.subscribe((next, prev) => {
  if (catalog?.index && next.statuses !== prev.statuses &&
      Object.entries(prev.statuses).some(([key, before]) => before.identity && next.statuses[key]?.identity !== before.identity))
    return clearRecent()
  if (catalog && (next.accounts !== prev.accounts || next.error !== prev.error || next.defaultNames !== prev.defaultNames))
    refreshRecent(catalog, app().workspaces)
})
useAgentAvailabilityStore.subscribe(() => {
  if (catalog?.index) refreshRecent(catalog, app().workspaces)
})

function checkRecent(scope: RecentScope, active: () => boolean) {
  if (!active() || catalog !== scope) fail()
  refreshRecent(scope, app().workspaces)
  if (catalog !== scope) fail()
}

export async function listRecent(id: string, workspaceId: string, active: () => boolean, destination?: ResumeDestination, forSplit = false,
  picker?: { query: ResumeQuery; generation: PaneGeneration }): Promise<Response> {
  const now = Date.now()
  if (picker && !picker.query?.refresh && catalog?.index && catalog.workspaceId === workspaceId && now < catalog.expires)
    return pageCatalog(catalog, picker.query, id, active, picker.generation)
  if (picker?.query?.cursor !== undefined) fail()
  const source = recentSource(app().workspaces, workspaceId, destination, !!picker) ?? fail()
  if (now < nextScan) fail()
  nextScan = now + RECENT_SCAN_INTERVAL_MS
  const scope: RecentScope = {
    workspaceId, destination,
    cwd: source.cwd,
    membership: source.membership,
    expires: now + RECENT_TTL_MS,
    reads: 0,
    handles: new Map(),
    scanning: new Set(),
    index: picker ? new ResumeCatalog(source.cwd, source.profiles) : undefined,
  }
  catalog = scope
  checkRecent(scope, active)
  if (picker) return pageCatalog(scope, picker.query, id, active, picker.generation)
  const rows: ProfileSession[] = []
  const unverified: ProfileSession[] = []
  let partial = source.profiles.size > MAX_PROFILES
  let failed = false
  for (const profile of [...source.profiles.values()].slice(0, MAX_PROFILES)) {
    // A profile may have no history directory yet. Always check the scope
    // after its lookup, including on failure, before starting another one.
    const listing = await remoteRecentSessions(scope.cwd, profile.agentId, profile.accountId).catch(() => undefined)
    checkRecent(scope, active)
    if (!listing) {
      failed = true
      continue
    }
    for (const sessionId of listing.omitted) unverified.push({ sessionId, title: '', updatedAtMs: 0, profile })
    partial ||= listing.partial
    for (const session of listing.sessions) rows.push({ ...session, profile })
  }
  const conflicts = await detachedConflicts()
  checkRecent(scope, active)
  const { recent, more } = registerRows(scope, rows, conflicts, forSplit)
  // The phone can reach an open session through its pane.
  const omitted = unverified.filter(({ sessionId, profile }) =>
    !scope.scanning?.has(sessionId) && !conflicts(sessionId, profile.agentId, scope.cwd)).length
  delete scope.scanning
  const note = [
    failed && 'Some session folders could not be read. Open those sessions on your PC.',
    omitted === 1 && '1 session could not be checked. Open it on your PC.',
    omitted > 1 && omitted + ' sessions could not be checked. Open them on your PC.',
    (partial || more) && 'This list is not complete. Open missing sessions on your PC.',
  ].filter(Boolean).join(' ')
  return note ? { id, recent, note } : { id, recent }
}

async function pageCatalog(scope: RecentScope, query: ResumeQuery, id: string, active: () => boolean, generation: PaneGeneration) {
  const check = () => {
    checkRecent(scope, active)
    if (Date.now() >= scope.expires) fail()
  }
  check()
  // A new search revokes every previous handle. A sparse search that is
  // still finding its first row can also keep scanning. Neither case
  // extends the lifetime of a single existing launch authorization.
  const renew = !query?.cursor || !scope.issued
  if (!query?.cursor) delete scope.preview
  const reply = await scope.index!.list(id, query, check, scope.scanning!, generation, scope.handles)
  check()
  const now = Date.now()
  if (renew) {
    scope.expires = now + RECENT_TTL_MS
    scope.issued = scope.handles.size !== 0
  }
  reply.resumeProgress!.remainingMs = scope.expires - now
  return reply
}

function registerRows(
  scope: RecentScope,
  rows: ProfileSession[],
  conflicts: DetachedConflict,
  forSplit: boolean,
): { recent: Recent[]; more: boolean } {
  const recent: Recent[] = []
  const seen = new Set<string>()
  for (const { profile, sessionId, title, updatedAtMs } of rows.sort((a, b) => b.updatedAtMs - a.updatedAtMs)) {
    const key = JSON.stringify([profile.agentId, profile.accountId, sessionId])
    if (!sessionId || scope.scanning?.has(sessionId) || seen.has(key)) continue
    if (conflicts(sessionId, profile.agentId, scope.cwd)) continue
    if (recent.length === MAX_RESULTS) return { recent, more: true }
    seen.add(key)
    const handle = random()
    scope.handles.set(handle, { ...profile, sessionId })
    const name = inferredTitle(title, { ...profile, sessionId, cwd: scope.cwd }) ?? profile.agentId
    const account = forSplit && recentAccount(profile.agentId, profile.accountId)
    recent.push({ id: handle, name, agent: profile.agentId, updatedAtMs, ...(account && { account }) })
  }
  return { recent, more: false }
}

// Tool rows belong to the open preview, for as long as it stays open. They
// neither consume its continuation nor extend any right to open or resume.
async function recentTool(q: Request, active: () => boolean): Promise<Response> {
  const { id, recentId, workspaceId, detail } = q
  const scope = catalog ?? fail()
  function preview() {
    checkRecent(scope, active)
    const current = scope.preview
    if (!recentId || scope.workspaceId !== workspaceId || current?.recentId !== recentId) fail()
    return current.target
  }
  const target = preview()
  // Each read verifies the whole transcript again. Never run two at once.
  if (scope.readingTool) fail()
  scope.readingTool = true
  const tool = await remoteRecentToolDetail(
    scope.cwd, target.agentId, target.sessionId, target.accountId, detail ?? fail(),
    ...(target.revision ? [target.revision] : []),
  ).catch(() => undefined)
  scope.readingTool = false
  if (preview() !== target) fail()
  return tool ? { id, tool } : { id, error: DETAIL_UNAVAILABLE }
}

export async function executeRecent(
  q: Request, active: () => boolean, checkPane?: () => void,
  split?: (target: RecentTarget) => Response,
): Promise<Response> {
  const { id, recentId, workspaceId, op, before } = q
  if (op === 'tool.get') return recentTool(q, active)
  const scope = catalog ?? fail()
  if (!recentId || scope.workspaceId !== workspaceId || (op !== 'thread.get' && op !== 'session.resume' && op !== 'pane.resume' && op !== 'session.split')) fail()
  if (scope.index && op !== 'thread.get' && op !== 'session.split') fail()
  if (!scope.index && op === 'session.split' && q.confirmed !== undefined) fail()
  if (op === 'pane.resume') {
    const dest = scope.destination
    if (!dest || !checkPane || !q.confirmed || scope.preview?.recentId !== recentId ||
        q.paneId !== dest.paneId || q.generation !== dest.generation || q.action !== dest.action) fail()
  } else if ((op === 'session.resume' || op === 'session.split') && scope.destination) fail()
  checkRecent(scope, active)
  let target: RecentTarget
  if (before !== undefined) {
    const prior = scope.preview
    if (op !== 'thread.get' || prior?.recentId !== recentId || prior.older !== before) fail()
    target = prior.target
  } else {
    if (scope.reads >= MAX_READS) fail()
    target = scope.handles.get(recentId) ?? fail()
  }
  scope.reads++
  // Consume the exact next cursor *before* IPC. A fresh open supersedes
  // even a read of the same handle. Only this object can publish its reply.
  const read: Preview = { recentId, target }
  scope.preview = read
  const { agentId, accountId, sessionId } = target
  function guard() {
    checkRecent(scope, active)
    if (scope.preview !== read || (before === undefined && scope.handles.get(read.recentId) !== read.target)) fail()
  }
  try {
    if (scope.index && op === 'session.split') {
      if (!split || !checkPane || !target.revision) fail()
      const verified = await prepareResume(scope.cwd, target, q, () => { guard(); checkPane() })
      guard()
      delete scope.preview
      scope.handles.delete(recentId)
      return split(verified)
    }
    const page = await remoteRecentThread(scope.cwd, agentId, sessionId, accountId, before,
      ...(target.revision ? [target.revision] : []))
    guard()
    if (!page.found) fail()
    if (op === 'thread.get') {
      // Without a cursor the preview allows no further page, only its tool rows.
      if (page.older !== undefined) {
        if (!validCursor(page.older) || page.older === before) fail()
        read.older = page.older
      }
      return { id, page }
    }
    const conflicts = await detachedConflicts()
    guard()
    if (op === 'pane.resume') {
      if (!isValidSessionId(agentId, sessionId) || conflicts(sessionId, agentId, scope.cwd)) fail()
      checkPane!()
      clearRecent()
      app().resumePaneSession(scope.workspaceId, scope.destination!.paneId, sessionId)
      return { id }
    }
    if (op === 'session.split') {
      if (!split || !isValidSessionId(agentId, sessionId) || conflicts(sessionId, agentId, scope.cwd)) fail()
      delete scope.preview
      scope.handles.delete(recentId)
      return split(target)
    }
    if (app().workspaces.length >= MAX_WORKSPACES) fail()
    if (conflicts(sessionId, agentId, scope.cwd)) fail()
    delete scope.preview
    scope.handles.delete(recentId)
    app().createWorkspace({
      background: true,
      cwd: scope.cwd,
      terminalCount: 0,
      agentIds: [],
      resumePanes: [{ ...target, cwd: scope.cwd }],
    })
    return { id }
  } catch {
    if (scope.preview === read) {
      delete scope.preview
      scope.handles.delete(recentId)
    }
    fail()
  }
}
