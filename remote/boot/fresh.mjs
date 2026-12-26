// New sessions before sign-in. They get the owner out of an expired login, a
// usage limit or a session that does not open: with nobody at the PC, the
// phone has no other way to repair any of that.
// The supervisor resolves every launch. The phone picks one by an opaque
// handle and a workspace it sees. It never names a path, command or argument.
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { displayAlias } from '../../src/remote/alias.ts'
import { random } from '../../src/remote/channel.ts'
import { MAX_PANES, MAX_WORKSPACES, WORKSPACE_ACCOUNT, validWorkspaceName } from '../../src/remote/protocol.ts'

export const RECOVERY = 'recovery'
export const RECOVERY_NAME = 'Recovery'
/** Beside the 64 saved ones. `MAX_FRESH` in remote_boot.rs allows as many. */
export const MAX_FRESH = 16

const names = { codex: 'Codex', 'claude-code': 'Claude Code' }
const fields = new Set(['id', 'op', 'workspaceId', 'paneId', 'generation', 'action', 'text', 'agent', 'account'])

/** Claude Code takes the id of a new session, so the desktop can resume it. */
function spec(launch, { workspaceId, workspaceName, cwd }) {
  const { agentId, args, meta } = launch
  const sessionId = agentId === 'claude-code' ? randomUUID() : undefined
  const name = names[agentId]
  return {
    ...launch, name, workspaceId, workspaceName, cwd, terminalId: randomUUID(), cols: 100, rows: 35,
    args: sessionId ? [...args, '--session-id', sessionId] : args,
    meta: { ...meta, fresh: { workspaceId, workspaceName, name, ...(sessionId ? { sessionId } : {}) } },
  }
}

/** What a running session needs to be shown and attached again. */
export function survivor({ terminalId, spawnId, cwd, meta }) {
  const { workspaceId, workspaceName, name } = meta.fresh
  return { terminalId, spawnId, cwd, meta, workspaceId, workspaceName, name, agentId: meta.agentId, cols: 100, rows: 35 }
}

/** `list` returns the specs of all panes, `start` settles once one runs. */
export function createFresh({ launches, home }, list, start) {
  const ids = launches.map(l => l.accountId?.toLowerCase()).filter(Boolean)
  const handles = new Map()
  const options = ['codex', 'claude-code'].flatMap(agent => {
    const rows = launches.filter(l => l.agentId === agent)
    if (!rows.length) return []
    const used = new Set()
    return [{ agent, accounts: rows.map((launch, i) => {
      const base = launch.accountId ? displayAlias(launch.label, ids) ?? 'Profile ' + i : 'Default'
      let name = base
      for (let n = 2; used.has(name.toLowerCase()); n++) name = base + ' (' + n + ')'
      used.add(name.toLowerCase())
      const id = random()
      handles.set(id, launch)
      return { id, name }
    }) }]
  })
  const place = { workspaceId: RECOVERY, workspaceName: RECOVERY_NAME, cwd: home }

  function pick(q, source) {
    if (q.account !== WORKSPACE_ACCOUNT) return handles.get(q.account)
    const own = source?.agentId === q.agent ? source.meta?.accountId ?? undefined : undefined
    return launches.find(l => l.agentId === q.agent && (l.accountId ?? undefined) === own)
  }
  async function create(q, source) {
    const { id, workspaceId, text } = q
    const refuse = error => ({ id, delivery: 'unsent', error })
    const launch = pick(q, source)
    const isWorkspace = q.op === 'workspace.create'
    if (Object.keys(q).some(k => !fields.has(k)) || launch?.agentId !== q.agent ||
        (!source && !(isWorkspace && workspaceId === RECOVERY)) ||
        (text !== undefined && (!isWorkspace || !validWorkspaceName(text))))
      return refuse('Not started. Check your choices and try again.')
    const panes = list()
    if (panes.filter(p => p.meta?.fresh).length >= MAX_FRESH ||
        panes.filter(p => p.workspaceId === workspaceId).length >= MAX_PANES && !isWorkspace ||
        new Set(panes.map(p => p.workspaceId)).size >= MAX_WORKSPACES - 1 && isWorkspace)
      return refuse('Not started. Too many sessions are open before sign-in.')
    const cwd = source?.cwd ?? home
    const pane = spec(launch, isWorkspace
      ? { workspaceId: randomUUID(), workspaceName: text?.trim() || basename(cwd) || 'Workspace', cwd }
      : { workspaceId, workspaceName: source.workspaceName, cwd })
    try { await start(pane) } catch { return refuse('Could not start this agent before sign-in. Try another account or agent.') }
    return { id, created: { workspaceId: pane.workspaceId, paneId: pane.terminalId } }
  }

  // Those with a login first. One that ends at once gives way to the next.
  const order = [...launches].sort((a, b) => Number(!!b.login) - Number(!!a.login))
  let turn = 0
  return { options, create, recovery: () => spec(order[turn++ % order.length], place) }
}
