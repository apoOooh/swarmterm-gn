import { useAppStore } from '@/store/app-store'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useSavedWorkspacesStore } from '@/store/saved-workspaces-store'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import { collectLeaves, findLeaf, type LeafNode } from '@/lib/layout-tree'
import { samePath } from '@/lib/folder-picker'
import { savedLeaves } from '@/lib/saved-workspace-restore'
import { getDetachedPanes } from '@/tauri/terminal-host'
import { readAgentThread } from '@/tauri/sessions'
import { remoteRecentSessions, remoteRecentThread, remoteThreadUpdate } from '@/tauri/remote'
import {
  getTerminalSpawnId,
  getTerminalDraftInfo,
  getTerminalAgentId,
  paneHasPromptDraft,
  readScreenText,
  remoteQuestion,
  resetTerminalInputSegment,
} from '@/lib/terminal-registry'
import { writeTerminalChecked, isTerminalAgentAlive } from '@/tauri/terminal'
import { SUBMIT_DELAY_MS } from '@/lib/war-room-delivery'
import { sanitizePromptText } from '@/lib/prompt-sanitize'
import { fail, paginate, supported, type Request, type Response, type Workspace } from './protocol'
import { random } from './channel'

const app = useAppStore.getState
const saved = useSavedWorkspacesStore.getState
const typing = useTerminalTypingStore.getState
const status = (id: string) => useAgentStateStore.getState().byId[id]?.state ?? 'unknown'
function label(
  name: string | undefined,
  agent: string | undefined,
  session: string | undefined,
  index: number,
) {
  return name || (agent || 'Shell') + ' · ' + (session?.slice(0, 8) || String(index + 1))
}
// A PTY can switch conversations without respawning. Keep the identity tuple
// local and issue a new opaque handle whenever the observed target changes.
type Target = {
  layout: string
  identity: string
  generation: string
  action?: { key: string; token: string }
}
const targets = new Map<string, Target>()
const answered = new Map<string, number>()
function layoutIdentity(workspace: string, pane: LeafNode) {
  return JSON.stringify([workspace, pane.id, pane.agentId, pane.accountId, pane.sessionId ?? pane.resumeSessionId])
}

// Invalidate even a switch away and back between two inventory polls.
useAppStore.subscribe((next, prev) => {
  if ((!targets.size && !answered.size) || next.workspaces === prev.workspaces) return
  const remaining = new Set(targets.keys())
  const removed = new Set(answered.keys())
  for (const w of next.workspaces) {
    for (const pane of collectLeaves(w.layout)) {
      removed.delete(pane.terminalId)
      const entry = targets.get(pane.terminalId)
      if (entry && entry.layout === layoutIdentity(w.id, pane)) remaining.delete(pane.terminalId)
    }
  }
  for (const tid of remaining) targets.delete(tid)
  for (const tid of removed) answered.delete(tid)
})

function target(workspace: string, pane: LeafNode) {
  const tid = pane.terminalId
  const state = useAgentStateStore.getState().byId[tid]
  // The screen includes unrelated status lines. A redraw can invalidate a
  // pending selection, but cannot prove a second question has arrived.
  const blocked = state?.state === 'blocked'
  if (!blocked || answered.get(tid) !== state.sinceMs) answered.delete(tid)
  const question = blocked && !answered.has(tid) ? remoteQuestion(tid) : undefined
  const layout = layoutIdentity(workspace, pane)
  const identity = JSON.stringify([getTerminalSpawnId(tid), getTerminalAgentId(tid)])
  let entry = targets.get(tid)
  if (entry?.identity !== identity || entry.layout !== layout) {
    entry = { layout, identity, generation: random() }
    targets.set(tid, entry)
  }
  // A task can end and another start during a single watch polling interval.
  // Rotate just the action token so this conversation's scrollback stays valid.
  if (state && (question || state.state === 'working')) {
    const key = JSON.stringify([state.state, state.sinceMs, question, question ? typing().inputRev[tid] : undefined])
    if (entry.action?.key !== key) entry.action = { key, token: random() }
  } else delete entry.action
  return { generation: entry.generation, question, action: entry.action?.token }
}

function inventory(): Workspace[] {
  const open = app().workspaces
  return [
    ...open.map((w) => ({
      id: w.id,
      name: w.name,
      saved: false,
      panes: collectLeaves(w.layout).map((p, i) => ({
        id: p.id,
        name: label(p.name, p.agentId, p.sessionId ?? p.resumeSessionId, i),
        agent: p.agentId || 'terminal',
        status: status(p.terminalId),
        history: !!(p.sessionId || p.resumeSessionId) && supported(p.agentId),
        ...target(w.id, p),
      })),
    })),
    ...saved()
      .entries.filter((w) => !open.some((o) => o.savedId === w.id))
      .map((w) => ({
        id: w.id,
        name: w.name,
        saved: true,
        panes: savedLeaves(w.layout).map((p, i) => ({
          id: w.updatedAt + '-' + i,
          name: label(p.name, p.agentId, p.sessionId, i),
          agent: p.agentId,
          status: 'saved',
          history: !!p.sessionId && supported(p.agentId),
        })),
      })),
  ]
}

type Profile = { agentId: string; accountId?: string }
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
function recentSource(workspaces: ReturnType<typeof app>['workspaces'], workspaceId: string) {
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

function refreshRecent(scope: RecentScope, workspaces: ReturnType<typeof app>['workspaces']) {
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

// The saved session can lag a crash. Keep excluding its ID, but also block
// the host's actual agent/folder across profiles until reattachment. Missing
// host metadata cannot rule out a conflict and therefore matches any value.
async function detachedConflicts() {
  const panes = await getDetachedPanes()
  const terminals = new Set(panes.map((pane) => pane.terminalId))
  const sessions = new Set<string>()
  if (terminals.size) {
    for (const entry of saved().entries) {
      for (const pane of savedLeaves(entry.layout)) {
        if (pane.terminalId && terminals.has(pane.terminalId) && pane.sessionId) sessions.add(pane.sessionId)
      }
    }
  }
  return (sessionId: string, agentId: string, cwd: string) =>
    sessions.has(sessionId) ||
    panes.some((pane) =>
      (!pane.meta?.agentId || pane.meta.agentId === agentId) &&
      (!pane.cwd?.trim() || !cwd?.trim() || samePath(pane.cwd, cwd)),
    )
}

async function listRecent(id: string, workspaceId: string, active: () => boolean): Promise<Response> {
  const source = recentSource(app().workspaces, workspaceId) ?? fail()
  const now = Date.now()
  if (now < nextScan) fail()
  nextScan = now + 3000
  const scope: RecentScope = {
    workspaceId,
    cwd: source.cwd,
    membership: source.membership,
    expires: now + 120000,
    reads: 0,
    handles: new Map(),
    excluded: new Set(),
  }
  catalog = scope
  checkRecent(scope, active)
  const rows = []
  for (const profile of [...source.profiles.values()].slice(0, 4)) {
    // A profile may have no history directory yet. Always check the scope
    // after its lookup, including on failure, before starting another one.
    const sessions = await remoteRecentSessions(scope.cwd, profile.agentId, profile.accountId).catch(() => [])
    checkRecent(scope, active)
    for (const session of sessions.slice(0, 40)) rows.push({ ...session, profile })
  }
  const conflicts = await detachedConflicts()
  checkRecent(scope, active)
  const recent: NonNullable<Response['recent']> = []
  const seen = new Set<string>()
  for (const { profile, sessionId, title, updatedAtMs } of rows.sort((a, b) => b.updatedAtMs - a.updatedAtMs)) {
    const key = JSON.stringify([profile.agentId, profile.accountId, sessionId])
    if (!sessionId || scope.excluded.has(sessionId) || conflicts(sessionId, profile.agentId, scope.cwd) || seen.has(key)) continue
    seen.add(key)
    const handle = random()
    scope.handles.set(handle, { ...profile, sessionId })
    const privateTitle = [scope.cwd, profile.accountId, sessionId].some((value) => value && title.includes(value))
    const name = privateTitle ? profile.agentId : title.trim().slice(0, 160) || profile.agentId
    recent.push({ id: handle, name, agent: profile.agentId, updatedAtMs })
    if (recent.length === 40) break
  }
  return { id, recent }
}

async function executeRecent(q: Request, active: () => boolean): Promise<Response> {
  const { id, recentId, workspaceId, op } = q
  const scope = catalog ?? fail()
  if (!recentId || scope.workspaceId !== workspaceId || (op !== 'thread.get' && op !== 'session.resume')) fail()
  checkRecent(scope, active)
  const target = scope.handles.get(recentId) ?? fail()
  if (++scope.reads > 60) fail()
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
    if (conflicts(sessionId, agentId, scope.cwd) || !scope.handles.has(recentId) || app().workspaces.length >= 32) fail()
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

export type Cursor = { version?: string }
export async function execute(q: Request, active: () => boolean, cursor?: Cursor): Promise<Response> {
  const { id, op, workspaceId, paneId, generation, text } = q
  if (!active() || typeof id !== 'string' || id.length > 80) fail()
  if (q.recentId !== undefined || (op === 'session.list' && workspaceId !== undefined)) {
    if (cursor || !workspaceId || q.paneId !== undefined) fail()
    return q.recentId !== undefined ? executeRecent(q, active) : listRecent(id, workspaceId, active)
  }
  async function thread(agentId: string, sessionId: string, accountId?: string): Promise<Response> {
    try {
      if (!cursor)
        return { id, page: await paginate(await readAgentThread(agentId, sessionId, accountId), q.before) }
      const [version, update] = await remoteThreadUpdate(agentId, sessionId, accountId, cursor.version)
      cursor.version = version
      return update ? { id, page: await paginate(update) } : { id }
    } catch {
      // Retry the full page even if the file did not change during the outage.
      if (cursor) delete cursor.version
      return { id, target: workspaceId + '/' + paneId, error: 'Transcript unavailable for this pane.' }
    }
  }
  const all = inventory()
  if (['workspace.list', 'pane.list', 'session.list'].includes(op)) return { id, workspaces: all }
  const item = all.find((w) => w.id === workspaceId) ?? fail()
  if (op === 'workspace.get') return { id, workspaces: [item] }
  const index = item.panes.findIndex((p) => p.id === paneId)
  if (['pane.get', 'session.get', 'agent.status'].includes(op)) {
    if (index < 0) fail()
    return { id, workspaces: [{ ...item, panes: [item.panes[index]] }] }
  }
  if (item.saved) {
    const w = saved().entries.find((s) => s.id === item.id) ?? fail()
    const leaves = savedLeaves(w.layout)
    function sessionOpen(session: string) {
      return app().workspaces.some((o) =>
        collectLeaves(o.layout).some((l) => l.sessionId === session || l.resumeSessionId === session),
      )
    }
    if (op === 'workspace.restore') {
      const canRestore = () =>
        active() &&
        saved().entries.find((entry) => entry.id === w.id) === w &&
        app().workspaces.length < 32 &&
        !app().workspaces.some((o) => o.savedId === w.id) &&
        !leaves.some((p) => p.sessionId && sessionOpen(p.sessionId))
      if (!canRestore()) fail()
      await saved().open(w.id, canRestore)
      if (!app().workspaces.some((o) => o.savedId === w.id)) fail()
      return { id }
    }
    const p = leaves[index]
    if (!p?.sessionId || !supported(p.agentId)) fail()
    if (op === 'thread.get') return thread(p.agentId, p.sessionId, p.accountId)
    if (op !== 'session.resume' || app().workspaces.length >= 32) fail()
    const conflicts = await detachedConflicts()
    if (
      !active() ||
      saved().entries.find((entry) => entry.id === w.id) !== w ||
      app().workspaces.length >= 32 ||
      conflicts(p.sessionId, p.agentId, p.cwd) ||
      sessionOpen(p.sessionId)
    ) fail()
    app().createWorkspace({
      background: true,
      cwd: p.cwd,
      terminalCount: 0,
      agentIds: [],
      resumePanes: [{ ...p, sessionId: p.sessionId }],
    })
    return { id }
  }
  const w = app().workspaces.find((s) => s.id === item.id) ?? fail()
  if (op === 'workspace.rename') {
    if (typeof text !== 'string' || !text.trim() || text.length > 80) fail()
    app().renameWorkspace(w.id, text)
    return { id }
  }
  if (op === 'workspace.close') {
    app().closeWorkspace(w.id)
    return { id, note: app().workspaces.includes(w) ? 'Check desktop for confirmation' : undefined }
  }
  if (op === 'workspace.create') {
    if (!supported(q.agent) || app().workspaces.length >= 32) fail()
    app().createWorkspace({ background: true, cwd: w.cwd, terminalCount: 1, agentIds: [q.agent!] })
    return { id }
  }
  const leaf = findLeaf(w.layout, paneId ?? '') ?? fail()
  const tid = leaf.terminalId
  const agent = leaf.agentId ?? ''
  const sid = leaf.sessionId ?? leaf.resumeSessionId
  const spawn = getTerminalSpawnId(tid)
  function guard() {
    const current = app().workspaces.find((s) => s.id === w.id)
    const pane = current && findLeaf(current.layout, leaf.id)
    if (!active() || !pane) fail()
    const currentTarget = target(w.id, pane)
    if (currentTarget.generation !== generation) fail()
    if (op === 'agent.answer' || op === 'agent.interrupt') {
      if (!q.action || q.action !== currentTarget.action) fail()
      if (op === 'agent.answer' && (!text || text !== currentTarget.question)) fail()
    }
  }
  guard()
  if (op === 'thread.get') {
    if (!sid || !supported(agent)) fail()
    const result = await thread(agent, sid, leaf.accountId)
    guard()
    return { ...result, generation }
  }
  if (op === 'pane.read') return { id, generation, output: readScreenText(tid, true).slice(-60000) }
  if (op === 'pane.create' || op === 'session.create') {
    if (!supported(q.agent) || item.panes.length >= 32) fail()
    app().splitPane(leaf.id, 'horizontal', q.agent, w.id)
    if (app().workspaces.find((o) => o.id === w.id)?.layout === w.layout) fail()
    return { id }
  }
  if (!spawn) fail()
  if (op === 'pane.close') {
    app().closePane(leaf.id)
    return { id, note: app().workspaces.includes(w) ? 'Check desktop for confirmation' : undefined }
  }
  if (!supported(agent) || getTerminalAgentId(tid) !== agent) fail()
  const rev = typing().inputRev[tid]
  if (typing().dirty[tid]) fail()
  let draftStamp: number | undefined
  async function send(data: string, expected: number | undefined, state: string) {
    if (!(await isTerminalAgentAlive(tid))) fail()
    guard()
    if (status(tid) !== state || typing().inputRev[tid] !== expected || getTerminalDraftInfo(tid)?.composing)
      fail()
    if (op === 'agent.answer') {
      const blocked = useAgentStateStore.getState().byId[tid]
      if (!text || blocked?.state !== 'blocked') fail()
      answered.set(tid, blocked.sinceMs)
    }
    if (op === 'prompt.send') {
      if (!getTerminalDraftInfo(tid)?.bracketed) fail()
      if (draftStamp === undefined) {
        if (typing().dirty[tid] || paneHasPromptDraft(tid)) fail()
        // Protect the pasted line before IPC, even if the phone leaves before Enter.
        resetTerminalInputSegment(tid)
        draftStamp = typing().markDraft(tid, Date.now())
      } else if (typing().lastKeyAt[tid] !== draftStamp) fail()
    }
    await writeTerminalChecked(tid, spawn!, data)
  }
  if (op === 'agent.interrupt') await send('\x03', rev, 'working')
  else if (op === 'agent.answer') await send('\r', rev, 'blocked')
  else if (op === 'prompt.send') {
    if (
      typeof text !== 'string' ||
      !text.trim() ||
      text.length > 16000 ||
      paneHasPromptDraft(tid) ||
      !getTerminalDraftInfo(tid)?.bracketed
    )
      fail()
    const body = sanitizePromptText(text).replace(/\r?\n/g, '\r')
    if (!body.trim() || body.trimStart().startsWith('/')) fail()
    await send('\x1b[200~' + body + '\x1b[201~', rev, 'idle')
    await new Promise((resolve) => setTimeout(resolve, SUBMIT_DELAY_MS))
    await send('\r', rev, 'idle')
    if (typing().inputRev[tid] === rev && typing().lastKeyAt[tid] === draftStamp)
      typing().clearTyping(tid)
  } else fail()
  return { id, note: 'Sent to pane' }
}
