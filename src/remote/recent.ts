import { collectLeaves } from '@/lib/layout-tree'
import { useAppStore, type Workspace } from '@/store/app-store'
import { remoteRecentSessions, remoteRecentThread, type RecentSession } from '@/tauri/remote'
import { random } from './channel'
import { detachedConflicts, type DetachedConflict } from './detached'
import {
  fail,
  MAX_WORKSPACES,
  paginate,
  RECENT_SCAN_INTERVAL_MS,
  RECENT_TTL_MS,
  supported,
  type Recent,
  type Request,
  type Response,
} from './protocol'

const app = useAppStore.getState
const MAX_PROFILES = 4
const MAX_RESULTS = 40
const MAX_READS = 60
const MAX_TITLE_LENGTH = 160

type Profile = { agentId: string; accountId?: string }
type ProfileSession = RecentSession & { profile: Profile }
type RecentTarget = Profile & { sessionId: string }
type RecentScope = {
  workspaceId: string
  cwd: string
  membership: string
  expires: number
  reads: number
  handles: Map<string, RecentTarget>
  excluded: Set<string>
}

// There is only one authenticated peer. Drop its entire catalog on peer
// replacement, including any scan still waiting for a native response.
let catalog: RecentScope | undefined
let nextScan = 0
export function clearRecent() {
  catalog = undefined
}
function recentSource(workspaces: readonly Workspace[], workspaceId: string) {
  const w = workspaces.find((item) => item.id === workspaceId)
  if (!w?.cwd) return
  const profiles = new Map<string, Profile>()
  for (const p of collectLeaves(w.layout)) {
    if (!p.agentId || !supported(p.agentId)) continue
    const profile = { agentId: p.agentId, accountId: p.accountId }
    profiles.set(JSON.stringify(profile), profile)
  }
  return { cwd: w.cwd, profiles, membership: JSON.stringify([...profiles.keys()].sort()) }
}

function refreshRecent(scope: RecentScope, workspaces: readonly Workspace[]) {
  const source = recentSource(workspaces, scope.workspaceId)
  if (Date.now() >= scope.expires || source?.cwd !== scope.cwd || source.membership !== scope.membership) {
    clearRecent()
    return
  }
  // An open then close between IPC calls must not make an old handle valid again.
  for (const w of workspaces) {
    for (const p of collectLeaves(w.layout)) {
      if (p.sessionId) scope.excluded.add(p.sessionId)
      if (p.resumeSessionId) scope.excluded.add(p.resumeSessionId)
    }
  }
  for (const [id, target] of scope.handles) {
    if (scope.excluded.has(target.sessionId)) scope.handles.delete(id)
  }
}
useAppStore.subscribe((next, prev) => {
  if (catalog && next.workspaces !== prev.workspaces) refreshRecent(catalog, next.workspaces)
})

function checkRecent(scope: RecentScope, active: () => boolean) {
  if (!active() || catalog !== scope) fail()
  refreshRecent(scope, app().workspaces)
  if (catalog !== scope) fail()
}

export async function listRecent(id: string, workspaceId: string, active: () => boolean): Promise<Response> {
  const source = recentSource(app().workspaces, workspaceId) ?? fail()
  const now = Date.now()
  if (now < nextScan) fail()
  nextScan = now + RECENT_SCAN_INTERVAL_MS
  const scope: RecentScope = {
    workspaceId,
    cwd: source.cwd,
    membership: source.membership,
    expires: now + RECENT_TTL_MS,
    reads: 0,
    handles: new Map(),
    excluded: new Set(),
  }
  catalog = scope
  checkRecent(scope, active)
  const rows: ProfileSession[] = []
  for (const profile of [...source.profiles.values()].slice(0, MAX_PROFILES)) {
    // A profile may have no history directory yet. Always check the scope
    // after its lookup, including on failure, before starting another one.
    const sessions = await remoteRecentSessions(scope.cwd, profile.agentId, profile.accountId).catch(() => [])
    checkRecent(scope, active)
    for (const session of sessions.slice(0, MAX_RESULTS)) rows.push({ ...session, profile })
  }
  const conflicts = await detachedConflicts()
  checkRecent(scope, active)
  return { id, recent: registerRows(scope, rows, conflicts) }
}

function registerRows(
  scope: RecentScope,
  rows: ProfileSession[],
  conflicts: DetachedConflict,
): Recent[] {
  const recent: Recent[] = []
  const seen = new Set<string>()
  for (const { profile, sessionId, title, updatedAtMs } of rows.sort((a, b) => b.updatedAtMs - a.updatedAtMs)) {
    const key = JSON.stringify([profile.agentId, profile.accountId, sessionId])
    if (!sessionId || scope.excluded.has(sessionId) || seen.has(key)) continue
    if (conflicts(sessionId, profile.agentId, scope.cwd)) continue
    seen.add(key)
    const handle = random()
    scope.handles.set(handle, { ...profile, sessionId })
    const privateTitle = [scope.cwd, profile.accountId, sessionId].some((value) => value && title.includes(value))
    const name = privateTitle ? profile.agentId : title.trim().slice(0, MAX_TITLE_LENGTH) || profile.agentId
    recent.push({ id: handle, name, agent: profile.agentId, updatedAtMs })
    if (recent.length === MAX_RESULTS) break
  }
  return recent
}

export async function executeRecent(q: Request, active: () => boolean): Promise<Response> {
  const { id, recentId, workspaceId, op } = q
  const scope = catalog ?? fail()
  if (!recentId || scope.workspaceId !== workspaceId || (op !== 'thread.get' && op !== 'session.resume')) fail()
  checkRecent(scope, active)
  const target = scope.handles.get(recentId) ?? fail()
  if (++scope.reads > MAX_READS) fail()
  const { agentId, accountId, sessionId } = target
  try {
    const thread = await remoteRecentThread(scope.cwd, agentId, sessionId, accountId)
    checkRecent(scope, active)
    if (!thread.found || !scope.handles.has(recentId)) fail()
    if (op === 'thread.get') {
      const page = await paginate(thread, q.before)
      checkRecent(scope, active)
      if (!scope.handles.has(recentId)) fail()
      return { id, page }
    }
    const conflicts = await detachedConflicts()
    checkRecent(scope, active)
    if (!scope.handles.has(recentId) || app().workspaces.length >= MAX_WORKSPACES) fail()
    if (conflicts(sessionId, agentId, scope.cwd)) fail()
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
    scope.handles.delete(recentId)
    fail()
  }
}
