import { useAppStore, visibleLeaves } from '@/store/app-store'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useSubagentStore } from '@/store/subagent-store'
import { runningSubagents } from '@/lib/subagent-count'
import { useSavedWorkspacesStore } from '@/store/saved-workspaces-store'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import { useTerminalTitleStore } from '@/store/terminal-title-store'
import { collectLeaves, findLeaf, type LeafNode } from '@/lib/layout-tree'
import { savedLeaves } from '@/lib/saved-workspace-restore'
import type { SavedWorkspace } from '@/lib/saved-workspaces'
import { remoteThreadUpdate } from '@/tauri/remote'
import {
  getTerminalSpawnId,
  getTerminalGeneration,
  getTerminalStatus,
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
import {
  fail,
  MAX_PANES,
  MAX_PROMPT_LENGTH,
  MAX_WORKSPACES,
  supported,
  validWorkspaceName,
  type LaunchAgent,
  type Request,
  type Response,
  type Workspace,
} from './protocol'
import { detachedConflicts } from './detached'
import { observeProfile } from './profile'
import { paneAccount, switchAccount, type AccountStamp } from './pane-account'
import { usageCatalog, refreshUsage } from './usage'
import { clearRecent, executeRecent, listRecent } from './recent'
import { clearLaunch, inspectLaunch, launchOptions, resolveLaunch, sameLaunch } from './launch'
import { random, valid as validCursor } from './channel'
import { createMediaIndex } from './media-index'
import { workspaceGeneration } from './close'
import { clearTitles, inventoryTitles } from './titles'

/** Revoke every selection issued only to the departing controller. */
export function clearPeerCatalogs({ keepSavedChats = false } = {}) {
  clearRecent()
  clearLaunch()
  clearTitles()
  // Keep the reading position on a transport retry, never an approval.
  if (keepSavedChats) {
    for (const target of savedTargets.values()) target.generation = random()
  } else savedTargets.clear()
  media.reset()
}

const app = useAppStore.getState
const saved = useSavedWorkspacesStore.getState
const typing = useTerminalTypingStore.getState
const status = (id: string) => useAgentStateStore.getState().byId[id]?.state ?? 'unknown'

// Two snapshots can share a timestamp. Use separate opaque handles for the
// chat identity and the current controller's consent to restore or resume.
type SavedTarget = { workspace: SavedWorkspace; identity: string; generation: string }
let savedTargets = new Map<string, SavedTarget>()
function savedContents({ updatedAt: _updated, autoOpen: _startup, ...contents }: SavedWorkspace) {
  return JSON.stringify(contents)
}

function savedInventory(entries: SavedWorkspace[]) {
  const next = new Map<string, SavedTarget>()
  for (const workspace of entries) {
    const previous = savedTargets.get(workspace.id)
    // Store snapshots are immutable. Compare content only when the store
    // replaces an object, e.g. on a change to the startup order.
    const unchanged = previous && (previous.workspace === workspace ||
      savedContents(previous.workspace) === savedContents(workspace))
    next.set(workspace.id, unchanged
      ? { ...previous, workspace }
      : { workspace, identity: random(), generation: random() })
  }
  savedTargets = next
  return [...next.values()]
}

// A PTY can switch conversations without respawning. Keep the identity tuple
// local and issue a new opaque handle whenever the observed target changes.
type Target = {
  accountStamp?: AccountStamp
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
  const account = paneAccount(pane, entry, state)
  return { generation: entry.generation, question, action: entry.action?.token, account }
}

// Capture the generation when a path enters the strip, even if opening it
// finishes after a session change or before the first phone connects.
const media = createMediaIndex((tid) => {
  for (const w of app().workspaces) {
    const pane = collectLeaves(w.layout).find(p => p.terminalId === tid)
    if (!pane) continue
    if (supported(pane.agentId) && getTerminalAgentId(tid) === pane.agentId &&
        getTerminalSpawnId(tid) && getTerminalStatus(tid).kind === 'running')
      return target(w.id, pane).generation
    break
  }
  return undefined
})

// A resume preference is not proof of the active conversation. Use both
// the observed session and the hook's PTY generation, even for an idle parent.
function liveSubagents({ terminalId: tid, agentId, sessionId }: LeafNode) {
  if (agentId !== 'claude-code' || !sessionId || getTerminalAgentId(tid) !== agentId ||
      !getTerminalSpawnId(tid) || getTerminalStatus(tid).kind !== 'running') return
  const { sessions, byId } = useSubagentStore.getState()
  if (sessions[tid] !== sessionId) return
  return runningSubagents(byId[tid], getTerminalGeneration(tid), Date.now()) || undefined
}

function inventory(): Workspace[] {
  const open = app().workspaces
  const snapshots = savedInventory(saved().entries.filter((w) => !open.some((o) => o.savedId === w.id)))
  const { titles } = useTerminalTitleStore.getState()
  const { label, finish } = inventoryTitles()
  const rows: Workspace[] = [
    ...open.map((w) => {
      // The desktop numbers only visible panes. Parked panes still have a live target.
      const numbers = new Map(visibleLeaves(w).map((p, i) => [p.id, i + 1] as const))
      return {
        id: w.id,
        name: w.name,
        saved: false,
        panes: collectLeaves(w.layout).map((p, i) => {
          const number = numbers.get(p.id) ?? null
          const current = target(w.id, p)
          return {
            id: p.id,
            number,
            name: label(p, w.cwd, number ?? 'parked ' + (i + 1), { id: p.terminalId, raw: titles[p.terminalId] }),
            agent: p.agentId || 'terminal',
            status: status(p.terminalId),
            subagents: liveSubagents(p),
            history: !!(p.sessionId || p.resumeSessionId) && supported(p.agentId),
            ...current,
            media: getTerminalStatus(p.terminalId).kind === 'running' ? media.list(current.generation) : undefined,
          }
        }),
      }
    }),
    ...snapshots.map(({ workspace: w, identity, generation }) => ({
      id: w.id,
      name: w.name,
      saved: true,
      generation,
      panes: savedLeaves(w.layout).map((p, i) => ({
        id: identity + '-' + i,
        action: generation + '-' + i,
        name: label(p, w.cwd, i + 1),
        agent: p.agentId,
        status: 'saved',
        history: !!p.sessionId && supported(p.agentId),
      })),
    })),
  ]
  finish()
  return rows
}

// Keep complete workspace rows in desktop order (open before saved). Reserve
// room under the channel's 730,000-byte limit for the watch event and notice.
function inventoryReply(id: string, rows: Workspace[], launch?: LaunchAgent[]): Response {
  const enc = new TextEncoder()
  const size = (value: unknown) => enc.encode(JSON.stringify(value)).length
  let room = 720000 - size({ id, workspaces: [], launch })
  const workspaces = rows.filter(row => {
    const bytes = size(row) + 1
    if (bytes > room) return false
    room -= bytes
    return true
  })
  if (workspaces.length === rows.length) return launch ? { id, workspaces, launch } : { id, workspaces }
  if (!launch) fail()
  return { id, workspaces, launch, note: 'Some workspaces are too large to show. Check your PC.' }
}

const CREATE_FIELDS = new Set(['id', 'op', 'workspaceId', 'paneId', 'generation', 'action', 'text', 'agent', 'account'])
async function createSession(q: Request, active: () => boolean): Promise<Response> {
  const { id, workspaceId, paneId, generation, text } = q
  const newWorkspace = q.op === 'workspace.create'
  if (Object.keys(q).some(key => !CREATE_FIELDS.has(key))) fail()
  if (typeof workspaceId !== 'string' || !workspaceId) fail()
  if (q.action !== undefined && (!paneId || typeof q.action !== 'string')) fail()
  if (text !== undefined && (!newWorkspace || !validWorkspaceName(text))) fail()
  const source = app().workspaces.find(w => w.id === workspaceId) ?? fail()
  function guard() {
    const state = app()
    const w = state.workspaces.find(row => row.id === workspaceId)
    if (!active() || !w || w.cwd !== source.cwd) fail()
    if (newWorkspace ? state.workspaces.length >= MAX_WORKSPACES : collectLeaves(w.layout).length >= MAX_PANES) fail()
    // Older phones also sent an anchor for workspace.create. Check it when
    // supplied. A split always needs a current, non-parked pane.
    if (!newWorkspace || paneId !== undefined || generation !== undefined) {
      if (typeof paneId !== 'string' || !paneId || (!newWorkspace && w.drawerLeafIds?.includes(paneId))) fail()
      const leaf = findLeaf(w.layout, paneId) ?? fail()
      if (target(w.id, leaf).generation !== generation) fail()
      if (!newWorkspace) return resolveLaunch(q.agent, q.account, { source: leaf, selections: w.accountSelections })
    }
    return resolveLaunch(q.agent, q.account)
  }
  const choice = guard()
  if (q.account !== undefined) {
    await inspectLaunch(source.cwd, choice)
    if (!sameLaunch(choice, guard())) fail()
  }
  const { agentId, profile } = choice
  const created = newWorkspace
    ? app().createWorkspace({
        background: true, cwd: source.cwd, terminalCount: 1, agentIds: [agentId],
        ...(text !== undefined ? { name: text.trim() } : {}),
        ...(profile?.accountId ? { accountIds: [profile.accountId] } : {}),
      })
    : app().splitPane(paneId!, 'horizontal', agentId, workspaceId, profile)
  if (!created) fail()
  return { id, created: { workspaceId: created.workspaceId, paneId: created.paneId } }
}

export type Cursor = { version?: string }
export async function execute(q: Request, active: () => boolean, cursor?: Cursor): Promise<Response> {
  const { id, op, workspaceId, paneId, generation, text } = q
  if (!active() || typeof id !== 'string' || id.length > 80) fail()
  if (q.lastPane !== undefined && op !== 'pane.close') fail()
  if (q.before !== undefined && (op !== 'thread.get' || cursor || !validCursor(q.before))) fail()
  if (cursor && op !== 'thread.get' && op !== 'pane.read') fail()
  if (op === 'media.read') {
    return media.read(q, () => {
      if (!active()) fail()
      const w = app().workspaces.find(row => row.id === workspaceId)
      const pane = w && findLeaf(w.layout, paneId ?? '')
      if (!w || !pane || target(w.id, pane).generation !== generation ||
          getTerminalStatus(pane.terminalId).kind !== 'running') fail()
      return pane.terminalId
    })
  }
  if (q.mediaId !== undefined || q.offset !== undefined || q.version !== undefined) fail()
  if (op === 'workspace.create' || op === 'pane.create' || op === 'session.create') {
    return createSession(q, active)
  }
  const changing = op === 'account.switch' || op === 'account.cancel'
  if (!changing && (q.account !== undefined || q.accountRevision !== undefined)) fail()
  if (op === 'account.refresh') {
    if (Object.keys(q).some(k => k !== 'id' && k !== 'op')) fail()
    refreshUsage(active)
    return { id }
  }
  if (q.recentId !== undefined || (op === 'session.list' && workspaceId !== undefined)) {
    if (cursor || !workspaceId || q.paneId !== undefined) fail()
    return q.recentId !== undefined ? executeRecent(q, active) : listRecent(id, workspaceId, active)
  }
  async function thread(
    agentId: string, sessionId: string, accountId: string | undefined, guard: () => void,
  ): Promise<Response> {
    // Only commit a watch version after rechecking ownership. An error or
    // superseded read must not suppress the next full page. Native also
    // returns ['', null] for one silent retry. Leave the version cleared
    // so the next poll is a full read and can report a sustained failure.
    const previous = cursor?.version
    if (cursor) delete cursor.version
    const profile = observeProfile(agentId, accountId)
    try {
      const update = await remoteThreadUpdate(agentId, sessionId, accountId, previous, q.before)
        .catch(() => undefined)
      guard()
      if (profile && !profile.current()) fail()
      if (!update)
        return { id, target: workspaceId + '/' + paneId, error: 'Transcript unavailable for this pane.' }
      const [version, page] = update
      if (cursor && version) cursor.version = version
      return page ? { id, page } : { id }
    } finally {
      profile?.unsubscribe()
    }
  }
  const all = inventory()
  if (['workspace.list', 'pane.list', 'session.list'].includes(op)) return inventoryReply(id, all, usageCatalog(launchOptions()))
  const item = all.find((w) => w.id === workspaceId) ?? fail()
  if (op === 'workspace.get') return inventoryReply(id, [item])
  const index = item.panes.findIndex((p) => p.id === paneId)
  if (['pane.get', 'session.get', 'agent.status'].includes(op)) {
    if (index < 0) fail()
    return inventoryReply(id, [{ ...item, panes: [item.panes[index]] }])
  }
  if (item.saved && changing) fail()
  if (item.saved) {
    const w = saved().entries.find((s) => s.id === item.id) ?? fail()
    const leaves = savedLeaves(w.layout)
    function sessionOpen(session: string) {
      return app().workspaces.some((o) =>
        collectLeaves(o.layout).some((l) => l.sessionId === session || l.resumeSessionId === session),
      )
    }
    const stillSaved = () =>
      active() &&
      savedTargets.get(w.id)?.generation === item.generation &&
      saved().entries.find((entry) => entry.id === w.id) === w &&
      !app().workspaces.some((o) => o.savedId === w.id)
    if (op === 'workspace.restore') {
      if (!generation || generation !== item.generation) fail()
      const canRestore = () =>
        stillSaved() &&
        app().workspaces.length < MAX_WORKSPACES &&
        !leaves.some((p) => p.sessionId && sessionOpen(p.sessionId))
      if (!canRestore()) fail()
      await saved().open(w.id, canRestore)
      if (!app().workspaces.some((o) => o.savedId === w.id)) fail()
      return { id }
    }
    const p = leaves[index]
    if (!p?.sessionId || !supported(p.agentId)) fail()
    if (op === 'thread.get') {
      return thread(p.agentId, p.sessionId, p.accountId, () => {
        // The desktop may forget, replace or restore the snapshot during IPC.
        if (!stillSaved()) fail()
      })
    }
    if (op !== 'session.resume' || !q.action || q.action !== item.panes[index].action ||
        app().workspaces.length >= MAX_WORKSPACES) fail()
    const conflicts = await detachedConflicts()
    if (
      !stillSaved() ||
      app().workspaces.length >= MAX_WORKSPACES ||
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
    if (!validWorkspaceName(text)) fail()
    app().renameWorkspace(w.id, text)
    return { id }
  }
  if (op === 'workspace.close') {
    if (generation !== workspaceGeneration(item)) fail()
    app().closeWorkspace(w.id, () => {
      if (!active()) return false
      const current = app().workspaces.find((row) => row.id === w.id)
      if (!current) return false
      const panes = collectLeaves(current.layout).map((pane) => ({ id: pane.id, ...target(current.id, pane) }))
      return generation === workspaceGeneration({ id: current.id, name: current.name, panes })
    })
    return { id, note: app().workspaces.includes(w) ? 'Check desktop for confirmation' : undefined }
  }
  const leaf = findLeaf(w.layout, paneId ?? '') ?? fail()
  const tid = leaf.terminalId
  const agent = leaf.agentId ?? ''
  const sid = leaf.sessionId ?? leaf.resumeSessionId
  const spawn = getTerminalSpawnId(tid)
  function stillCurrent() {
    if (!active()) return false
    const current = app().workspaces.find((s) => s.id === w.id)
    if (!current) return false
    if (op === 'pane.close' && q.lastPane !== (current.layout.type === 'leaf')) return false
    const pane = findLeaf(current.layout, leaf.id)
    if (!pane) return false
    const currentTarget = target(w.id, pane)
    if (currentTarget.generation !== generation) return false
    // Neither a prompt nor consent to close can transfer to another task.
    // Idle panes have no action, so compare even when the request omitted it.
    if (changing && (w.cwd !== current.cwd || w.name !== current.name || !q.accountRevision || q.accountRevision !== currentTarget.account?.revision)) return false
    if ((changing || op === 'prompt.send' || op === 'pane.close') && q.action !== currentTarget.action) return false
    if (op === 'agent.answer' || op === 'agent.interrupt') {
      if (!q.action || q.action !== currentTarget.action) return false
      if (op === 'agent.answer' && (!text || text !== currentTarget.question)) return false
    }
    return true
  }
  function guard() {
    if (!stillCurrent()) fail()
  }
  guard()
  if (op === 'thread.get') {
    if (!sid || !supported(agent)) fail()
    const result = await thread(agent, sid, leaf.accountId, guard)
    return { ...result, generation }
  }
  if (op === 'pane.read') return { id, generation, output: readScreenText(tid, true).slice(-60000) }
  if (!spawn) fail()
  if (op === 'pane.close') {
    app().closePane(leaf.id, stillCurrent)
    return { id, note: app().workspaces.includes(w) ? 'Check desktop for confirmation' : undefined }
  }
  if (!supported(agent) || getTerminalAgentId(tid) !== agent) fail()
  if (changing) return switchAccount(q, leaf, leaf.cwd ?? w.cwd, item.panes[index].account ?? fail(), guard, active)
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
    const state = status(tid)
    if (
      (state !== 'idle' && state !== 'working') ||
      typeof text !== 'string' ||
      !text.trim() ||
      text.length > MAX_PROMPT_LENGTH ||
      paneHasPromptDraft(tid) ||
      !getTerminalDraftInfo(tid)?.bracketed
    )
      fail()
    const body = sanitizePromptText(text).replace(/\r?\n/g, '\r')
    if (!body.trim() || body.trimStart().startsWith('/')) fail()
    await send('\x1b[200~' + body + '\x1b[201~', rev, state)
    await new Promise((resolve) => setTimeout(resolve, SUBMIT_DELAY_MS))
    await send('\r', rev, state)
    if (typing().inputRev[tid] === rev && typing().lastKeyAt[tid] === draftStamp)
      typing().clearTyping(tid)
  } else fail()
  return { id, note: 'Sent to pane' }
}
