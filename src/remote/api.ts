import { clearQuestionForms, deliverQuestion, forgetQuestion, legacyCommit, questionForm } from './questions'
import { clearControls, taskControl } from './task-control'
import { clearTaskSample, readTasks } from './tasks'
import { useAppStore, visibleLeaves } from '@/store/app-store'
import { beforeSignIn } from '@/lib/boot-panes'
import { moveToDesktop } from '@/lib/desktop-move'
import { usePendingSwitchStore } from '@/store/pending-switch-store'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useSubagentStore } from '@/store/subagent-store'
import { runningSubagents } from '@/lib/subagent-count'
import { useSavedWorkspacesStore } from '@/store/saved-workspaces-store'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import { useTerminalTitleStore } from '@/store/terminal-title-store'
import { collectLeaves, findLeaf, roomiestSplit, type LeafNode } from '@/lib/layout-tree'
import { hiddenLeafIds } from '@/lib/floating-panes'
import { visibleLayout } from '@/lib/pane-drawer'
import { savedLeaves } from '@/lib/saved-workspace-restore'
import type { SavedWorkspace } from '@/lib/saved-workspaces'
import { remoteAgentTree, remoteThreadUpdate } from '@/tauri/remote'
import {
  getTerminalSpawnId, getTerminalAccountId, getTerminalDraftInfo, getRemoteScreen,
  getTerminalGeneration,
  getTerminalStatus,
  getTerminalAgentId,
  readScrollback,
  getRemoteInput,
  getRemoteQuestions,
} from '@/lib/terminal-registry'
import { searchProject } from '@/tauri/remote-files'
import { clearUploads, upload } from './attachments'
import { clearCli, cliState, commandList, liveOutput, refreshClaudeModel } from './cli'
import { clearQueues, paneQueue, steerQueue } from './cli-queue'
import { clearManualViews, manualOutput, pressMenuKey } from './menu-key'
import { checkAlive, isSending, requireDrawn, typedJustNow, deliverInput, type Destination } from './delivery'
import { DeliveryError } from './delivery-error'
import { clearForce, deliverForced, honest, paneForce } from './force'
import { clearDrafts, finishDraft, paneDraft } from './leftover'
import {
  fail,
  MAX_PANES,
  MAX_WORKSPACES,
  WORKSPACE_ACCOUNT,
  supported,
  validWorkspaceName,
  type LaunchAgent,
  type Message,
  type Pane,
  type Request,
  type Response,
  type Workspace,
} from './protocol'
import { readToolDetail } from './tool-detail'
import { detachedConflicts } from './detached'
import { observeProfile } from './profile'
import { changePool, paneAccount, switchAccount, type AccountStamp } from './pane-account'
import { usageCatalog, refreshUsage, watchUsage, type UsageCursor } from './usage'
import { clearRecent, executeRecent, listRecent } from './recent'
import { clearLaunch, inspectLaunch, launchOptions, resolveLaunch, resolvePool, sameLaunch } from './launch'
import { clearPools, managePools, pickedPool } from './pools'
import { random, valid as validCursor } from './channel'
import { createMediaIndex } from './media-index'
import { workspaceGeneration } from './close'
import { clearTitles, inventoryTitles } from './titles'
import { refuse } from './reason'

/** Revoke every selection issued only to the departing controller. */
export function clearPeerCatalogs({ keepSavedChats = false } = {}) {
  clearTaskSample()
  clearControls()
  treeReads.length = 0
  clearUploads()
  clearRecent()
  clearLaunch({ keepPicks: keepSavedChats })
  if (!keepSavedChats) clearPools()
  clearTitles()
  clearCli()
  clearManualViews()
  clearQuestionForms()
  clearDrafts()
  clearForce()
  clearQueues()
  for (const target of targets.values()) {
    delete target.image
    delete target.completedEffort
    delete target.usageCursor
    delete target.lastMediaProbe
  }
  // Keep the reading position on a transport retry, never an approval.
  if (keepSavedChats) {
    for (const target of savedTargets.values()) target.generation = random()
  } else savedTargets.clear()
  media.reset(keepSavedChats)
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
  notice: string
  image?: { handle: string; submitted: number; revision?: number; matched?: string; ambiguous?: boolean }
  usageCursor?: UsageCursor
  lastMediaProbe?: { paths: string; at: number }
  accountStamp?: AccountStamp
  layout: string
  /** The conversation and process, each unknown until first reported. */
  session?: string
  spawn?: string
  boundAgent?: string
  /** Started to continue some earlier conversation, not a new one. */
  continues?: boolean
  generation: string
  action?: { key: string; token: string }
  slash?: { state: 'idle' | 'working'; since: number; revision?: number; token: string }
  completedEffort?: { action: string; slash: string; revision?: number; idleSince: number; at: number }
  unknownSince?: number
  /** Recent action tokens of intervals in which the chat itself was open. */
  chat?: string[]
}
const RECENT_CHAT = 20
const targets = new Map<string, Target>()
// A tap on Claude's effort control can cross the end of the current turn.
// Only a directly observed completion can carry its paired tokens forward.
// A poll alone can miss a question or a second turn between two frames.
const EFFORT_GRACE_MS = 3000
useAgentStateStore.subscribe((next, prev) => {
  if (next.byId === prev.byId) return
  for (const [tid, entry] of targets) {
    const from = prev.byId[tid], to = next.byId[tid]
    if (from?.state === to?.state && from?.sinceMs === to?.sinceMs) continue
    delete entry.completedEffort
    const { action, slash } = entry
    if (entry.boundAgent !== 'claude-code' || !entry.spawn || slash?.state !== 'working') continue
    // Invalidate even a round trip through another state in the same ms.
    delete entry.slash
    if (from?.state === 'working' && to?.state === 'idle' && action && slash.since === from.sinceMs &&
        typing().inputRev[tid] === slash.revision) {
      entry.completedEffort = {
        action: action.token, slash: slash.token, revision: slash.revision, idleSince: to.sinceMs, at: Date.now(),
      }
    }
  }
})
// The store changes synchronously but the renderer respawns the PTY later.
// Keep this barrier through peer changes, even for an unnamed first session.
const retiring = new Map<string, string>()
const answered = new Map<string, { since: number; questions: number }>()
type Project = { id: string; cwd: string }
function layoutIdentity(workspace: Project, pane: LeafNode) {
  return JSON.stringify([workspace.id, pane.id, pane.cwd ?? workspace.cwd, pane.agentId, pane.accountId, pane.unverifiedSession ? pane.reportedThread?.id : undefined])
}
const sessionOf = (pane: LeafNode) => ({
  session: pane.sessionId ?? pane.resumeSessionId, continues: pane.continueSession !== undefined,
})

// A new pane reports its process and then its session ID only after it was
// shown. Learning a value for the first time does not replace the target, so
// a draft for the pane stays with it. Any change of a known value does,
// including to nothing. A pane told to continue an earlier conversation is
// not new: its first ID replaces the target. Record each observation: the
// next one is compared with it, even if no poll ran in between.
function sameTarget(entry: Target, now: Pick<Target, 'layout' | 'session' | 'spawn' | 'boundAgent' | 'continues'>) {
  if (entry.layout !== now.layout) return false
  for (const key of ['session', 'spawn', 'boundAgent'] as const) {
    if (entry[key] && entry[key] !== now[key]) return false
  }
  if (now.continues && entry.session !== now.session) return false
  Object.assign(entry, now)
  return true
}

// Invalidate even a switch away and back between two inventory polls.
useAppStore.subscribe((next, prev) => {
  if ((!targets.size && !answered.size && !retiring.size) || next.workspaces === prev.workspaces) return
  const remaining = new Set(targets.keys())
  const removed = new Set([...answered.keys(), ...retiring.keys()])
  for (const w of next.workspaces) {
    for (const pane of collectLeaves(w.layout)) {
      removed.delete(pane.terminalId)
      const entry = targets.get(pane.terminalId)
      if (entry && sameTarget(entry, { ...entry, layout: layoutIdentity(w, pane), ...sessionOf(pane) }))
        remaining.delete(pane.terminalId)
    }
  }
  for (const tid of remaining) {
    targets.delete(tid)
    forgetQuestion(tid)
  }
  for (const tid of removed) {
    answered.delete(tid)
    retiring.delete(tid)
  }
})

/** Does the expected agent run in this pane? */
function isRunning({ terminalId: tid, agentId }: LeafNode) {
  return supported(agentId) && getTerminalAgentId(tid) === agentId &&
    !!getTerminalSpawnId(tid) && getTerminalStatus(tid).kind === 'running'
}

function previewThread(pane: LeafNode) {
  const report = pane.reportedThread
  if (pane.unverifiedSession && !pane.sessionId && !pane.resumeSessionId && report &&
    isRunning(pane) && getTerminalSpawnId(pane.terminalId) === report.spawn &&
    pane.accountId === getTerminalAccountId(pane.terminalId)) return report.id
}

function target(workspace: Project, pane: LeafNode) {
  const tid = pane.terminalId
  const old = retiring.get(tid)
  if (old) {
    const next = getTerminalSpawnId(tid)
    // A failed launch has no spawn ID. Expose its terminal error and
    // history normally, while writes still require a live process.
    if (next === old || (!next && !['error', 'exited'].includes(getTerminalStatus(tid).kind))) fail()
    retiring.delete(tid)
  }
  const state = useAgentStateStore.getState().byId[tid]
  // The screen includes unrelated status lines. A redraw can invalidate a
  // pending selection, but cannot prove a second question has arrived.
  const blocked = state?.state === 'blocked'
  const last = answered.get(tid)
  // A second dialog can follow without a gap that the detector would see.
  if (!blocked || last?.since !== state.sinceMs || last.questions !== getRemoteQuestions(tid)) answered.delete(tid)
  const running = isRunning(pane)
  const live = blocked && running
  const unknown = running && (!state || state.state === 'unknown')
  // A Codex side question can keep the title blocked even after submitting
  // a form. Resume only verified empty chat, retaining the answer replay guard.
  const observedField = live || unknown ? getRemoteInput(tid) : undefined
  const chat = pane.agentId === 'codex' && observedField?.input === 'message' && observedField.composer?.empty
  const field = !answered.has(tid) || chat ? observedField : undefined
  const input = live ? field?.input ?? 'wait' : unknown && field?.composer?.empty ? 'message' as const : undefined
  const question = live ? field?.question : undefined
  const observed = {
    layout: layoutIdentity(workspace, pane), ...sessionOf(pane),
    spawn: getTerminalSpawnId(tid), boundAgent: getTerminalAgentId(tid) ?? undefined,
  }
  let entry = targets.get(tid)
  if (!entry || !sameTarget(entry, observed)) {
    entry = { ...observed, generation: random(), notice: random() }
    targets.set(tid, entry)
  }
  entry.unknownSince = !state || state.state === 'unknown' ? entry.unknownSince ?? Date.now() : undefined
  // A task can end and another start during a single watch polling interval.
  // Rotate just the action token so this conversation's scrollback stays valid.
  if (state && (live || state.state === 'working')) {
    const key = JSON.stringify([state.state, state.sinceMs, live ? typing().inputRev[tid] : undefined,
      input, question, field?.context, field?.steps, field?.cols])
    if (entry.action?.key !== key) entry.action = { key, token: random() }
    const { token } = entry.action
    if ((state.state === 'working' || field?.composer) && !entry.chat?.includes(token))
      entry.chat = [...(entry.chat ?? []), token].slice(-RECENT_CHAT)
  } else delete entry.action
  const account = paneAccount(pane, entry, state)
  // Keep the ordinary idle action undefined for existing phones.
  if ((state?.state === 'idle' || state?.state === 'working') && supported(pane.agentId)) {
    const revision = typing().inputRev[tid]
    if (entry.slash?.state !== state.state || entry.slash.since !== state.sinceMs || entry.slash.revision !== revision)
      entry.slash = { state: state.state, since: state.sinceMs, revision, token: random() }
  } else delete entry.slash
  return { notice: entry.notice, generation: entry.generation, input, question, action: entry.action?.token, account, slash: entry.slash?.token }
}

// Capture the generation when a path enters the strip, even if opening it
// finishes after a session change or before the first phone connects.
const media = createMediaIndex((tid) => {
  for (const w of app().workspaces) {
    const pane = collectLeaves(w.layout).find(p => p.terminalId === tid)
    if (!pane) continue
    if (isRunning(pane) && !retiring.has(tid)) return target(w, pane).generation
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

/** An agent without a status for longer than this is not just starting. */
const START_MS = 15_000
/** Why there is no status yet, or none any more. */
function phase(tid: string) {
  if (status(tid) !== 'unknown') return
  const { kind } = getTerminalStatus(tid)
  if (kind === 'exited' || kind === 'error') return 'exited' as const
  const since = targets.get(tid)?.unknownSince ?? 0
  return kind !== 'running' || Date.now() - since < START_MS ? 'starting' as const : undefined
}

// One pane that cannot be read must not hide every other pane. Without a
// generation the phone can see this row but not act on it.
function readable(pane: { id: string; agentId?: string }, read: () => Pane): Pane {
  try {
    return read()
  } catch {
    return { id: pane.id, name: 'Unavailable pane', agent: pane.agentId || 'terminal', status: 'unknown', history: false }
  }
}

// The slash token pins the idle interval and the desktop input revision.
// Never stop an active process, a pending account switch or a local draft.
function resumeHere(p: LeafNode, idle?: string) {
  const tid = p.terminalId
  if (!idle || useAgentStateStore.getState().byId[tid]?.state !== 'idle' || !isRunning(p) || p.accountId !== getTerminalAccountId(tid) ||
      usePendingSwitchStore.getState().byId[tid] || liveSubagents(p) || isSending(tid) || typedJustNow(tid) ||
      getTerminalDraftInfo(tid)?.composing !== false) return
  const field = getRemoteInput(tid)
  // An empty composer can coexist with queued work, even during an idle
  // transition. Recheck after the asynchronous transcript and host reads.
  if (!field?.composer?.empty || field.queue) return
  const screen = getRemoteScreen(tid)
  if (screen && !screen.menu && !screen.held && screen.requestedAt === undefined) return idle
}

export function noticeFor(tid: string) {
  for (const w of app().workspaces) {
    const pane = collectLeaves(w.layout).find(p => p.terminalId === tid)
    if (pane) return target(w, pane).notice
  }
}

function inventory(watching?: () => boolean, watched?: Request): Workspace[] {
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
        panes: collectLeaves(w.layout).map((p, i) => readable(p, () => {
          const number = numbers.get(p.id) ?? null
          const current = target(w, p)
          const running = isRunning(p)
          const tid = p.terminalId
          const session = p.sessionId ?? p.resumeSessionId
          const selected = watched?.workspaceId === w.id && watched.paneId === p.id
          if (watching && running && p.agentId === 'codex' && session && p.accountId === getTerminalAccountId(tid)) {
            const owner = targets.get(tid)!
            const cursor = owner.usageCursor ??= {}
            void watchUsage(cursor, tid, session, p.accountId,
              status(tid) === 'working' || selected, () =>
              watching() && targets.get(tid) === owner && owner.usageCursor === cursor &&
              owner.spawn === getTerminalSpawnId(tid) && isRunning(p) && p.accountId === getTerminalAccountId(tid))
          }
          const why = phase(p.terminalId)
          const preview = previewThread(p)
          const draft = running ? paneDraft(p.terminalId, current.generation) : undefined
          const cliQueue = running ? paneQueue(p.terminalId, current.generation) : undefined
          return {
            id: p.id,
            number,
            cliQueue,
            name: label(p, w.cwd, number ?? 'parked ' + (i + 1), { id: p.terminalId, raw: titles[p.terminalId] }),
            agent: p.agentId || 'terminal',
            status: status(p.terminalId),
            subagents: liveSubagents(p),
            files: running ? true as const : undefined,
            agentTree: (p.sessionId || p.resumeSessionId) && supported(p.agentId) ? true as const : undefined,
            history: !!(p.sessionId || p.resumeSessionId || preview) && supported(p.agentId),
            historyPreview: preview ? true : undefined,
            ...current,
            ...(running && selected && watched?.forms && watched.generation === current.generation
              ? { questionForm: questionForm(tid, current.generation, current.action) } : {}),
            resumeHere: resumeHere(p, current.slash),
            beforeSignIn: running && beforeSignIn(tid, getTerminalSpawnId(tid)) ? true as const : undefined,
            draft,
            anyway: running && !cliQueue ? paneForce(p.terminalId, current.generation, why === 'starting') : undefined,
            phase: why,
            ...(running && cliState({
              tid: p.terminalId, generation: current.generation, agent: p.agentId!,
              sessionId: session, accountId: p.accountId, watched: selected,
            })),
            media: getTerminalStatus(p.terminalId).kind === 'running' ? media.list(current.generation) : undefined,
          }
        })),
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

// The next inventory can be a second away. An editor opened until then would
// show the old pool and have its changes refused.
function withLaunch(reply: Response): Response {
  return reply.error ? reply : { ...reply, launch: usageCatalog(launchOptions()) }
}

// Keep complete workspace rows in desktop order (open before saved). Reserve
// room under the channel's 730,000-byte limit for the watch event and notice.
function inventoryReply(id: string, rows: Workspace[], launch?: LaunchAgent[]): Response {
  const enc = new TextEncoder()
  const size = (value: unknown) => enc.encode(JSON.stringify(value)).length
  let room = 720000 - size({ id, workspaces: [], launch })
  // Never trade a workspace for the optional, watched-pane form.
  if (rows.some(w => w.panes.some(p => p.questionForm)) && size(rows) > room) {
    for (const w of rows) for (const p of w.panes) delete p.questionForm
  }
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

/** Nobody at the PC chose a place for a session started from the phone. The
 * requested pane only decides the workspace and the account. */
function placeSession(workspaceId: string, paneId: string) {
  const w = app().workspaces.find(row => row.id === workspaceId) ?? fail()
  const visible = visibleLayout(w.layout, hiddenLeafIds(w.drawerLeafIds ?? [], w.floating ?? []))
  return visible ? roomiestSplit(visible, paneId) : { leafId: paneId, direction: 'horizontal' as const }
}

const CREATE_FIELDS = new Set(['id', 'op', 'workspaceId', 'paneId', 'generation', 'action', 'text', 'agent', 'account',
  'pool', 'poolRevision'])
async function createSession(q: Request, active: () => boolean): Promise<Response> {
  const { id, workspaceId, paneId, generation, text } = q
  const newWorkspace = q.op === 'workspace.create'
  const resume = q.op === 'session.split'
  if (resume) {
    if (!q.recentId || !q.account || q.account === WORKSPACE_ACCOUNT ||
        (q.confirmed !== undefined && q.confirmed !== true) ||
        Object.keys(q).some(k => !['id', 'op', 'workspaceId', 'paneId', 'generation', 'agent', 'account', 'recentId', 'confirmed'].includes(k))) fail()
  } else if (Object.keys(q).some(key => !CREATE_FIELDS.has(key))) fail()
  if (typeof workspaceId !== 'string' || !workspaceId) fail()
  if (q.action !== undefined && (!paneId || typeof q.action !== 'string')) fail()
  if (text !== undefined && (!newWorkspace || !validWorkspaceName(text))) fail()
  if (q.pool === undefined ? q.poolRevision !== undefined : q.account !== undefined) fail()
  const source = app().workspaces.find(w => w.id === workspaceId) ?? fail()
  const resolve = (split?: Parameters<typeof resolveLaunch>[2]) =>
    q.pool === undefined ? resolveLaunch(q.agent, q.account, split) : resolvePool(q.agent, pickedPool(q))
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
      if (target(w, leaf).generation !== generation) fail()
      if (!newWorkspace) return resolve({ source: leaf, selections: w.accountSelections })
    }
    return resolve()
  }
  const choice = guard()
  if (q.account !== undefined || q.pool !== undefined) {
    await inspectLaunch(source.cwd, choice)
    if (!sameLaunch(choice, guard())) fail()
  }
  const { agentId, profile } = choice
  if (resume) {
    return executeRecent(q, active, () => {
      if (!sameLaunch(choice, guard())) fail()
    }, target => {
      if (!sameLaunch(choice, guard()) || target.agentId !== agentId || target.accountId !== profile?.accountId) fail()
      const place = placeSession(workspaceId, paneId!)
      const created = app().splitPane(paneId!, place.direction, agentId, workspaceId, profile, place.leafId, target.sessionId) ?? fail()
      return { id, created: { workspaceId: created.workspaceId, paneId: created.paneId } }
    })
  }
  const place = newWorkspace ? undefined : placeSession(workspaceId, paneId!)
  const created = !place
    ? app().createWorkspace({
        background: true, cwd: source.cwd, terminalCount: 1, agentIds: [agentId],
        ...(text !== undefined ? { name: text.trim() } : {}),
        ...(profile?.accountId ? { accountIds: [profile.accountId] } : {}),
        ...(profile?.poolId ? { poolIds: [profile.poolId],
          accountSelections: { [agentId]: { mode: 'pool' as const, poolId: profile.poolId } },
        } : profile?.accountId ? {
          accountSelections: { [agentId]: { mode: 'fixed' as const, accountId: profile.accountId } },
        } : {}),
      })
    : app().splitPane(paneId!, place.direction, agentId, workspaceId, profile, place.leafId)
  if (!created) fail()
  return { id, created: { workspaceId: created.workspaceId, paneId: created.paneId } }
}

// A burst allows drilling into a chain of children while bounding native scans.
const treeReads: number[] = []
const treeFields = new Set(['id', 'op', 'workspaceId', 'paneId', 'generation', 'action', 'branch', 'before'])

// Codex converts pasted image paths into temporary files. Its numbered
// placeholder alone cannot identify a phone upload. Bind a confirmed Enter
// only to the unique new image row while the local input is untouched.
const IMAGE_WINDOW = 60000
function bindImage(target: Target, tid: string, messages: Message[]) {
  const image = target.image
  if (!image || image.ambiguous || image.revision !== typing().inputRev[tid]) return
  const now = Date.now()
  if (now < image.submitted || now - image.submitted > IMAGE_WINDOW) return
  const candidates = messages.filter(m => m.role === 'user' && Date.parse(m.at ?? '') >= image.submitted)
  if (candidates.length > 1) image.ambiguous = true
  const first = candidates[0]
  if (candidates.length !== 1 || !first.codexImage || first.text !== '[Image #1]' ||
      Date.parse(first.at!) > now || (image.matched && image.matched !== first.key)) return
  image.matched = first.key
  first.imageReceipt = image.handle
}

export type Cursor = { version?: string; media?: string; image?: string }
export async function execute(
  q: Request, active: () => boolean, cursor?: Cursor, watched?: Request, paired: () => boolean = active,
): Promise<Response> {
  const { id, op, workspaceId, paneId, generation, text } = q
  if (!active() || typeof id !== 'string' || id.length > 80) fail()
  if (q.forSplit !== undefined || q.resumeQuery !== undefined) {
    if (op !== 'session.list' || !workspaceId || q.forSplit !== true || cursor ||
        Object.keys(q).some(k => !['id', 'op', 'workspaceId', 'forSplit', 'resumeQuery'].includes(k))) fail()
    return listRecent(id, workspaceId, active, undefined, true, q.resumeQuery === undefined ? undefined : {
      query: q.resumeQuery, generation: (w, pane) => target(w, pane).generation,
    })
  }
  const formAction = op === 'question.open' || op === 'question.submit'
  if (q.forms !== undefined) fail()
  if (formAction) {
    const fields = ['id', 'op', 'workspaceId', 'paneId', 'generation', 'agent', 'action', 'formToken']
    if (op === 'question.submit') fields.push('answer', 'confirmed')
    if (Object.keys(q).some(k => !fields.includes(k)) || !workspaceId || !paneId || !generation ||
        typeof q.formToken !== 'string' || !q.formToken || q.formToken.length > 128) fail()
  } else if (q.formToken !== undefined || q.answer !== undefined) fail()
  if (op === 'tasks.control') {
    if (!q.taskControl || Object.keys(q).some(k => !['id','op','taskControl'].includes(k))) fail()
    const result = await taskControl(q.taskControl, active, () => app().workspaces.flatMap(w =>
      collectLeaves(w.layout).filter(p => !retiring.has(p.terminalId) && isRunning(p) && p.accountId === getTerminalAccountId(p.terminalId)).map(p => ({
        workspaceId: w.id, paneId: p.id, generation: target(w,p).generation,
        projectDrive: (p.cwd ?? w.cwd)?.match(/^[a-z]:/i)?.[0].toUpperCase(),
        terminal: p.terminalId, spawn: getTerminalSpawnId(p.terminalId), session: p.sessionId ?? p.resumeSessionId,
        agent: p.agentId, account: p.accountId,
      }))))
    if (!active()) fail()
    return { id, taskControl: result }
  }
  if (op === 'tasks.get') {
    if (Object.keys(q).some(key => key !== 'id' && key !== 'op')) fail()
    const result = await readTasks()
    if (!active()) fail()
    return { id, ...result }
  }
  if (op === 'agent.tree') {
    if (Object.keys(q).some(key => !treeFields.has(key)) || !validCursor(generation) ||
        typeof paneId !== 'string' || typeof workspaceId !== 'string' ||
        (q.branch !== undefined && !validCursor(q.branch)) ||
        (q.before !== undefined && !q.branch)) fail()
  } else if (q.branch !== undefined) fail()
  if (op === 'pool.save' || op === 'pool.delete' || op === 'pool.unblock') return withLaunch(await managePools(q, active))
  const poolChange = op === 'pool.join' || op === 'pool.leave' || op === 'pool.rotate'
  const creates = op === 'workspace.create' || op === 'pane.create' || op === 'session.create' || op === 'session.split'
  if (!poolChange && !creates && (q.pool !== undefined || q.poolRevision !== undefined)) fail()
  if ([q.members, q.threshold, q.weeklyThreshold, q.whenExhausted].some(v => v !== undefined) || (!poolChange && q.rotate !== undefined)) fail()
  const finishing = op === 'draft.send' || op === 'draft.clear'
  if (op !== 'slash.send' && (q.slash !== undefined || (q.confirmed !== undefined && op !== 'pane.resume' && op !== 'pane.desktop' && op !== 'session.split' && op !== 'account.force' && op !== 'menu.key' && op !== 'queue.steer' && op !== 'question.submit' && !finishing && q.anyway === undefined))) fail()
  if (op !== 'queue.steer' && q.queue !== undefined) fail()
  if (!finishing && q.draft !== undefined) fail()
  if (q.anyway !== undefined && op !== 'prompt.send' && op !== 'draft.send' &&
      !(op === 'pane.read' && q.manual === true && !q.confirmed && typeof q.anyway === 'string' && q.anyway)) fail()
  if (q.manual !== undefined && (op !== 'pane.read' || cursor || q.manual !== true || q.offset !== undefined)) fail()
  if (op !== 'menu.key' && [q.menu, q.view, q.key].some(v => v !== undefined)) fail()
  if (q.lastPane !== undefined && op !== 'pane.close') fail()
  if (q.before !== undefined && ((op !== 'thread.get' && op !== 'agent.tree') || cursor || !validCursor(q.before))) fail()
  if ((q.detail !== undefined) !== (op === 'tool.get') || (op === 'tool.get' && !validCursor(q.detail))) fail()
  if (cursor && op !== 'thread.get' && op !== 'pane.read') fail()
  if (q.attachments !== undefined && op !== 'prompt.send') fail()
  if (op !== 'attachment.upload' && [q.name, q.size, q.data, q.handle].some(v => v !== undefined)) fail()
  if (op === 'media.read' || op === 'media.thumb') {
    return media[op === 'media.read' ? 'read' : 'thumb'](q, () => {
      if (!active()) fail()
      const w = app().workspaces.find(row => row.id === workspaceId)
      const pane = w && findLeaf(w.layout, paneId ?? '')
      if (!w || !pane || target(w, pane).generation !== generation ||
          getTerminalStatus(pane.terminalId).kind !== 'running') fail()
      return pane.terminalId
    })
  }
  if (q.mediaId !== undefined || (q.offset !== undefined && op !== 'attachment.upload' &&
      (op !== 'pane.read' || cursor || !Number.isSafeInteger(q.offset) || q.offset <= 0)) || q.version !== undefined || q.length !== undefined) fail()
  if (creates) return createSession(q, active)
  const changing = poolChange || op === 'account.switch' || op === 'account.cancel' || op === 'account.force'
  if (!changing && (q.account !== undefined || q.accountRevision !== undefined)) fail()
  if (op === 'account.refresh') {
    if (Object.keys(q).some(k => k !== 'id' && k !== 'op')) fail()
    refreshUsage(active)
    return { id }
  }
  if (op === 'pane.desktop') {
    if (!active() || !workspaceId || !paneId || !generation || !q.action || q.confirmed !== true ||
        Object.keys(q).some(k => !['id', 'op', 'workspaceId', 'paneId', 'generation', 'action', 'confirmed'].includes(k))) fail()
    const w = app().workspaces.find(row => row.id === workspaceId) ?? fail()
    const p = findLeaf(w.layout, paneId) ?? fail()
    const tid = p.terminalId
    const spawn = getTerminalSpawnId(tid) ?? fail()
    const valid = () => {
      const current = app().workspaces.find(row => row.id === workspaceId)
      const leaf = current && findLeaf(current.layout, paneId)
      if (!current || !leaf || !active() || leaf.terminalId !== tid || !beforeSignIn(tid, spawn)) return false
      const issued = target(current, leaf)
      return issued.generation === generation && resumeHere(leaf, issued.slash) === q.action
    }
    if (!valid() || !await moveToDesktop(p, spawn, valid)) fail()
    retiring.set(tid, spawn)
    targets.delete(tid)
    answered.delete(tid)
    return { id }
  }
  if (op === 'pane.resume' || (op === 'session.list' && paneId !== undefined)) {
    const action = q.action
    if (!workspaceId || !paneId || !generation || !action || cursor || !active()) fail()
    function verify() {
      const w = app().workspaces.find(row => row.id === workspaceId) ?? fail()
      const p = findLeaf(w.layout, paneId!) ?? fail()
      const issued = target(w, p)
      if (!active() || issued.generation !== generation || resumeHere(p, issued.slash) !== action) fail()
      return p.terminalId
    }
    const tid = verify()
    if (op === 'session.list') {
      if (q.recentId !== undefined) fail()
      return listRecent(id, workspaceId, active, { paneId, generation, action })
    }
    if (q.confirmed !== true || !q.recentId) fail()
    await checkAlive(tid)
    await requireDrawn(tid)
    verify()
    return executeRecent(q, active, () => {
      verify()
      retiring.set(tid, getTerminalSpawnId(tid) ?? fail())
      targets.delete(tid)
      answered.delete(tid)
    })
  }
  if (q.recentId !== undefined || (op === 'session.list' && workspaceId !== undefined)) {
    if (cursor || !workspaceId || q.paneId !== undefined) fail()
    return q.recentId !== undefined ? executeRecent(q, active) : listRecent(id, workspaceId, active)
  }
  // A saved or resumed conversation had messages. Without its file they are
  // unavailable, not missing.
  function resumed(result: Response): Response {
    return result.page?.absent ? { ...result, page: { ...result.page, absent: undefined } } : result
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
  const all = inventory(op === 'workspace.list' ? active : undefined, watched)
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
    // The desktop may forget, replace or restore the snapshot during IPC.
    const guard = () => { if (!stillSaved()) fail() }
    if (op === 'thread.get') {
      return resumed(await thread(p.agentId, p.sessionId, p.accountId, guard))
    }
    if (op === 'tool.get') return readToolDetail(q, { ...p, agentId: p.agentId, sessionId: p.sessionId }, guard)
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
      const panes = collectLeaves(current.layout).map((pane) => ({ id: pane.id, ...target(current, pane) }))
      return generation === workspaceGeneration({ id: current.id, name: current.name, panes })
    })
    return { id, note: app().workspaces.includes(w) ? 'Check desktop for confirmation' : undefined }
  }
  const leaf = findLeaf(w.layout, paneId ?? '') ?? fail()
  const tid = leaf.terminalId
  const agent = leaf.agentId ?? ''
  const sid = leaf.sessionId ?? leaf.resumeSessionId
  const spawn = getTerminalSpawnId(tid)
  function currentTarget() {
    if (!active()) return
    const current = app().workspaces.find((s) => s.id === w.id)
    if (!current) return
    if (op === 'pane.close' && q.lastPane !== (current.layout.type === 'leaf')) return
    const pane = findLeaf(current.layout, leaf.id)
    if (!pane || pane.terminalId !== tid) return
    const issued = target(current, pane)
    if (issued.generation !== generation || current.cwd !== w.cwd) return
    if (changing && (w.name !== current.name ||
        !q.accountRevision || q.accountRevision !== issued.account?.revision || q.action !== issued.action)) return
    // Close consent stays pinned through desktop approval. Delivery checks
    // its own action at every step, including verified selection changes.
    if (op === 'pane.close' && q.action !== issued.action) return
    return issued
  }
  const stillCurrent = () => currentTarget() !== undefined
  const guard = () => currentTarget() ?? fail()
  const issued = guard()
  if (op === 'agent.tree') {
    if (!sid || !supported(agent) || !item.panes[index]?.agentTree) fail()
    const now = performance.now()
    while (treeReads.length && now - treeReads[0] >= 10000) treeReads.shift()
    if (treeReads.length >= 12) return { id, error: 'Please wait a moment before opening another agent.' }
    const profile = observeProfile(agent, leaf.accountId)
    treeReads.push(now)
    try {
      const tree = await remoteAgentTree(agent, sid, leaf.accountId, q.branch, q.before).catch(() => undefined)
      guard()
      if (profile && !profile.current()) fail()
      if (!tree || (q.branch && (!tree.page || !tree.agents.some(a => a.id === q.branch))))
        return { id, error: 'Agent history unavailable. Reopen the agent list.' }
      const page = q.branch ? tree.page : undefined
      // Detail handles resolve against the main session, never a child.
      for (const row of page?.messages ?? []) if (row.activity?.kind === 'tool') delete row.activity.detail
      const result = { id, generation, agents: tree.agents, partial: tree.partial, page }
      if (new TextEncoder().encode(JSON.stringify(result)).length > 729000)
        return { id, error: 'Agent history is too large to show.' }
      return result
    } finally {
      profile?.unsubscribe()
    }
  }
  if (op === 'tool.get') {
    if (!sid || !supported(agent)) fail()
    return readToolDetail(q, { agentId: agent, sessionId: sid, accountId: leaf.accountId }, guard)
  }
  if (op === 'thread.get') {
    if (!sid) {
      const preview = previewThread(leaf)
      if (!preview || !supported(agent)) fail()
      const checkPreview = () => {
        guard()
        const current = app().workspaces.find(row => row.id === w.id)
        const pane = current && findLeaf(current.layout, leaf.id)
        if (!pane || previewThread(pane) !== preview) fail()
      }
      const result = await thread(agent, preview, leaf.accountId, checkPreview)
      checkPreview()
      for (const row of result.page?.messages ?? []) if (row.activity?.kind === 'tool') delete row.activity.detail
      return { ...resumed(result), generation }
    }
    if (!supported(agent)) fail()
    // A detection can finish after the transcript was last written.
    const handles = item.panes[index].media?.map(m => m.id).join(',')
    // The transcript can arrive before acceptance clears the field.
    const image = targets.get(tid)?.image?.handle
    if (cursor && (cursor.media !== handles || cursor.image !== image)) {
      delete cursor.version
      cursor.media = handles
      cursor.image = image
    }
    const result = await thread(agent, sid, leaf.accountId, guard)
    const owner = targets.get(tid)
    if (result.page && owner && sid && supported(agent) && isRunning(leaf)) {
      await media.detect(tid, w.cwd, leaf.name ?? agent, result.page.messages, owner,
        () => stillCurrent() && isRunning(leaf))
      guard()
    }
    if (result.page) media.annotate(issued.generation, result.page.messages, tid, leaf.id, leaf.uploadOwner ?? leaf.id)
    if (cursor && agent === 'codex' && owner && isRunning(leaf) && result.page?.found)
      bindImage(owner, tid, result.page.messages)
    return { ...(sid === leaf.resumeSessionId ? resumed(result) : result), generation }
  }
  if (op === 'pane.read' && q.manual === true) {
    if (!spawn || !supported(agent) || getTerminalAgentId(tid) !== agent || q.offset !== undefined) fail()
    if (q.anyway !== undefined) {
      // Inventory was rebuilt synchronously above. Never substitute a newer
      // view for the offer being reviewed or issue a manual key capability.
      if (item.panes[index]?.anyway?.id !== q.anyway) fail()
      return { id, generation, ...liveOutput(tid) }
    }
    return { id, generation, ...manualOutput(tid, issued.generation) }
  }
  if (op === 'pane.read' && q.offset !== undefined) {
    const page = readScrollback(tid, q.offset)
    if (!page) fail()
    return { id, generation, ...page }
  }
  if (op === 'pane.read') return { id, generation, ...liveOutput(tid) }
  if (!spawn) fail()
  if (op === 'pane.close') {
    app().closePane(leaf.id, stillCurrent)
    return { id, note: app().workspaces.includes(w) ? 'Check desktop for confirmation' : undefined }
  }
  if (!supported(agent) || getTerminalAgentId(tid) !== agent) fail()
  const fileTarget = { terminalId: tid, spawnId: spawn, expectedCwd: leaf.cwd ?? w.cwd }
  // Files belong to this conversation. An upload takes longer than many
  // tasks, and the message checks the field itself before it uses them.
  const fileScope = JSON.stringify([w.id, leaf.id, issued.generation])
  if (op === 'file.search' || op === 'attachment.upload') {
    if (!item.panes[index]?.files) fail()
    if (op === 'attachment.upload') {
      if (issued.input && issued.input !== 'message') refuse('uploadChanged')
      return upload(q, fileScope)
    }
    if (typeof text !== 'string' || text.length > 128) fail()
    const matches = await searchProject(fileTarget, text)
    // Names in a folder do not depend on what the agent is doing meanwhile.
    guard()
    if (getTerminalStatus(tid).kind !== 'running') fail()
    return { id, matches }
  }
  if (changing) {
    // The full live guard still applies until acceptance. Only an ordinary
    // fixed pick can outlive a peer, on this exact pane and process.
    const samePane = () => paired() && targets.get(tid)?.generation === generation && getTerminalSpawnId(tid) === spawn
    return (poolChange ? changePool : switchAccount)(
      q, leaf, leaf.cwd ?? w.cwd, item.panes[index].account ?? fail(), guard, active, samePane)
  }
  if (['slash.send', 'menu.key', 'command.list'].includes(op) && q.agent !== agent) fail()
  if (formAction) {
    if (q.agent !== agent || q.action !== issued.action) throw new DeliveryError('view')
    return deliverQuestion(q, {
      tid, spawn, generation: issued.generation, guard, current: guard,
      consumeAnswer: () => {
        const state = useAgentStateStore.getState().byId[tid]
        if (state?.state === 'blocked')
          answered.set(tid, { since: state.sinceMs, questions: getRemoteQuestions(tid) })
      },
    })
  }
  const legacy = op === 'agent.answer' || (op === 'prompt.send' && issued.input === 'answer')
  if (op === 'menu.key' || legacy) clearQuestionForms()
  const commit = legacy ? legacyCommit(tid, issued.generation) : undefined
  if (op === 'command.list') return { id, generation, ...commandList(agent, fileTarget, issued.generation, leaf.accountId) }
  if (op === 'queue.steer') return steerQueue(q, { tid, spawn, generation: issued.generation, guard })
  if (agent === 'claude-code' && ((op === 'menu.key' && q.key === 'enter') ||
      (op === 'slash.send' && typeof text === 'string' && /^\/(model|effort)(?: |$)/.test(text))))
    refreshClaudeModel(tid, issued.generation)
  if (op === 'menu.key') return pressMenuKey(q, { tid, spawn, generation: issued.generation, guard })
  if (finishing && q.anyway === undefined)
    return honest(q, tid, () => finishDraft(q, { tid, spawn, generation: issued.generation, guard }))
  const destination: Destination = {
    tid, spawn, fileTarget, fileScope, uploadOwner: leaf.uploadOwner ?? leaf.id, current: guard,
    imageAccepted: agent !== 'codex' ? undefined : (handle, submitted) => {
      const owner = targets.get(tid)
      if (!active() || !owner || owner.generation !== generation) return
      const previous = owner.image
      owner.image = { handle, submitted, revision: typing().inputRev[tid],
        ambiguous: !!previous && !previous.matched && submitted - previous.submitted < IMAGE_WINDOW }
    },
    sawChat: () => q.action === undefined || !!targets.get(tid)?.chat?.includes(q.action),
    consumeAnswer: since => {
      commit?.()
      answered.set(tid, { since, questions: getRemoteQuestions(tid) })
    },
  }
  return honest(q, tid, async () => {
    if (q.anyway !== undefined) return deliverForced(q, destination)
    if (op !== 'slash.send' || agent !== 'claude-code' || typeof text !== 'string' ||
        !/^\/effort(?: (?:low|medium|high|xhigh|max|auto))?$/.test(text)) return deliverInput(q, destination)
    try {
      return await deliverInput(q, destination)
    } catch (error) {
      // deliverStrict converts *every* failure after attempting a write to
      // a distinct delivery outcome. Only restart an unsent preflight.
      if (!(error instanceof DeliveryError) || error.reason !== 'stale') throw error
      const idle = guard()
      const entry = targets.get(tid)
      const edge = entry?.completedEffort
      const now = useAgentStateStore.getState().byId[tid]
      if (!entry || !edge || edge.action !== q.action || edge.slash !== q.slash ||
          now?.state !== 'idle' || now.sinceMs !== edge.idleSince || !idle.slash || idle.action ||
          typing().inputRev[tid] !== edge.revision || Date.now() < edge.at || Date.now() - edge.at >= EFFORT_GRACE_MS)
        throw error
      delete entry.completedEffort
      return deliverInput({ ...q, action: undefined, slash: idle.slash }, destination)
    }
  })
}
