import { useAppStore } from '@/store/app-store'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useSavedWorkspacesStore } from '@/store/saved-workspaces-store'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import { collectLeaves, findLeaf } from '@/lib/layout-tree'
import { savedLeaves } from '@/lib/saved-workspace-restore'
import { readAgentThread, type AgentThread } from '@/tauri/sessions'
import { invoke } from '@tauri-apps/api/core'
import {
  getTerminalSpawnId,
  getTerminalDraftInfo,
  getTerminalAgentId,
  paneHasPromptDraft,
  readScreenText,
  remoteQuestion,
} from '@/lib/terminal-registry'
import { writeTerminalChecked, isTerminalAgentAlive } from '@/tauri/terminal'
import { SUBMIT_DELAY_MS } from '@/lib/war-room-delivery'
import { sanitizePromptText } from '@/lib/prompt-sanitize'
import { fail, paginate, supported, type Request, type Response, type Workspace } from './protocol'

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
        generation: getTerminalSpawnId(p.terminalId),
        question: status(p.terminalId) === 'blocked' ? remoteQuestion(p.terminalId) : undefined,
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

export type Cursor = { version?: string }
export async function execute(q: Request, active: () => boolean, cursor?: Cursor): Promise<Response> {
  const { id, op, workspaceId, paneId, generation, text } = q
  if (!active() || typeof id !== 'string' || id.length > 80) fail()
  async function thread(agentId: string, sessionId: string, accountId?: string): Promise<Response> {
    if (!cursor)
      return { id, page: await paginate(await readAgentThread(agentId, sessionId, accountId), q.before) }
    const [version, update] = await invoke<[string, AgentThread | null]>('remote_thread_update', {
      agentId,
      sessionId,
      accountId,
      previous: cursor.version,
    })
    cursor.version = version
    return update ? { id, page: await paginate(update) } : { id }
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
    if (op === 'workspace.restore') {
      await saved().open(w.id)
      if (!app().workspaces.some((o) => o.savedId === w.id)) fail()
      return { id }
    }
    const p = savedLeaves(w.layout)[index]
    if (!p?.sessionId || !supported(p.agentId)) fail()
    if (op === 'thread.get') return thread(p.agentId, p.sessionId, p.accountId)
    if (op !== 'session.resume' || app().workspaces.length >= 32) fail()
    if (
      app().workspaces.some((o) =>
        collectLeaves(o.layout).some((l) => (l.sessionId ?? l.resumeSessionId) === p.sessionId),
      )
    )
      fail()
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
  function guard() {
    const current = app().workspaces.find((s) => s.id === w.id)
    const pane = current && findLeaf(current.layout, leaf.id)
    if (
      !active() ||
      !pane ||
      pane.terminalId !== tid ||
      (pane.agentId ?? '') !== agent ||
      pane.accountId !== leaf.accountId ||
      (pane.sessionId ?? pane.resumeSessionId) !== sid ||
      !generation ||
      generation !== getTerminalSpawnId(tid)
    )
      fail()
  }
  if (op === 'thread.get') {
    if (!sid || !supported(agent)) fail()
    return thread(agent, sid, leaf.accountId)
  }
  if (op === 'pane.read') return { id, output: readScreenText(tid, true).slice(-60000) }
  if (op === 'pane.create' || op === 'session.create') {
    if (!supported(q.agent) || item.panes.length >= 32) fail()
    app().splitPane(leaf.id, 'horizontal', q.agent, w.id)
    if (app().workspaces.find((o) => o.id === w.id)?.layout === w.layout) fail()
    return { id }
  }
  guard()
  if (op === 'pane.close') {
    app().closePane(leaf.id)
    return { id, note: app().workspaces.includes(w) ? 'Check desktop for confirmation' : undefined }
  }
  if (!supported(agent) || !generation || getTerminalAgentId(tid) !== agent) fail()
  const rev = typing().inputRev[tid]
  if (typing().dirty[tid]) fail()
  async function send(data: string, expected: number | undefined, state: string) {
    if (!(await isTerminalAgentAlive(tid))) fail()
    guard()
    if (status(tid) !== state || typing().inputRev[tid] !== expected || getTerminalDraftInfo(tid)?.composing)
      fail()
    if (op === 'agent.answer' && (!text || remoteQuestion(tid) !== text)) fail()
    await writeTerminalChecked(tid, generation!, data)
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
  } else fail()
  return { id, note: 'Sent to pane' }
}
