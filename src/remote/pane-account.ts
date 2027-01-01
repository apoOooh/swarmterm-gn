import { cancelAccountSwitch, confirmRemoteSwitch, requestAccountSwitch } from '@/components/TerminalPane/account-switch-runtime'
import type { PendingSwitch } from '@/lib/account-switch'
import { findLeaf, type LeafNode } from '@/lib/layout-tree'
import { poolErrorClass } from '@/lib/pool-log'
import { bindResumeTransfers } from '@/lib/session-transfer'
import {
  getTerminalDraftInfo, getRemoteInput, getRemoteScreen, getTerminalAccountId, getTerminalAgentId, getTerminalGeneration, getTerminalSpawnId, getTerminalStatus,
} from '@/lib/terminal-registry'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { useSubagentStore } from '@/store/subagent-store'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import { TYPING_QUIET_MS } from '@/lib/war-room-nudge'
import { useAppStore } from '@/store/app-store'
import { usePendingSwitchStore } from '@/store/pending-switch-store'
import { isTerminalAgentAlive } from '@/tauri/terminal'
import { random, valid } from './channel'
import { inspectLaunch, launchOptions, pickRevision, resolveLaunch, resolvePool, sameLaunch } from './launch'
import { profileDirectory } from './profile'
import { panePool, pickedPool, poolHas, rotatePane } from './pools'
import { fail, supported, switchProblems, switchReasons, type PaneAccountState, type Request } from './protocol'

export type AccountStamp = { key: string; pending?: PendingSwitch; token: string }

// The runner issues a background revision only for a pool move or a
// verified limited manual pick. Bind it to the original pane and spawn.
function allowsHold(p: PendingSwitch, pane: LeafNode, hold: string) {
  if (p.force || p.remote?.allowHold) return false
  if (hold !== 'background') return p.source === 'user' && (hold === 'draft' || hold === 'subagents')
  const pool = p.source === 'pool' ? p.poolId : p.joinPoolId
  const eligible = pool ? pool === pane.poolId :
    p.source === 'user' && p.poolId === undefined && p.joinPoolId === undefined && pane.poolId === undefined
  return !!p.backgroundRevision && !p.backgroundApproval &&
    p.agentId === 'claude-code' && eligible &&
    !!p.spawnId && p.spawnId === getTerminalSpawnId(pane.terminalId)
}

// Bind consent to this input revision and this set of agents, and
// check both again after the asynchronous session transfer.
function forceBinding(tid: string, hold: string, state?: { state: string; sinceMs: number }) {
  const typing = useTerminalTypingStore.getState()
  const info = getTerminalDraftInfo(tid)
  const last = typing.lastKeyAt[tid]
  if (!state || !info || info.composing || typing.dirty[tid] ||
      (last !== undefined && Date.now() - last < TYPING_QUIET_MS)) return
  const screen = getRemoteScreen(tid)
  const input = getRemoteInput(tid)
  const retry = hold === 'background' && input?.retry === true &&
    (state.state === 'working' || state.state === 'blocked')
  if (state.state !== 'idle' && !retry) return
  if (!screen || screen.held || screen.menu || screen.requestedAt !== undefined || !input?.composer ||
      input.question || input.menu || input.queue || input.list || input.input === 'answer') return
  const { empty, text } = input.composer
  if (hold === 'draft' ? empty || !text.trim() : !empty) return
  const agents = useSubagentStore.getState().byId[tid]
  return JSON.stringify([state.state, state.sinceMs, typing.inputRev[tid], agents, text])
}

export function paneAccount(
  pane: LeafNode, entry: { accountStamp?: AccountStamp }, state?: { state: string; sinceMs: number },
): PaneAccountState | undefined {
  const { terminalId: tid, agentId, accountId, poolId } = pane
  if (!supported(agentId) || !getTerminalSpawnId(tid) || getTerminalStatus(tid).kind !== 'running' ||
      getTerminalAgentId(tid) !== agentId || getTerminalAccountId(tid) !== accountId) return
  const rows = launchOptions().find(row => row.agent === agentId)?.accounts
  const handle = (id?: string) => {
    if (id !== undefined && !profileDirectory(agentId, id)) return
    return rows?.find(row => resolveLaunch(agentId, row.id).profile?.accountId === id)?.id
  }
  const current = handle(accountId)
  if (!current) return
  const { byId, hold, error, recovery } = usePendingSwitchStore.getState()
  const pending = byId[tid]
  const reason = hold[tid]
  const session = pane.sessionId ?? pane.resumeSessionId
  const generation = getTerminalGeneration(tid)
  const binding = pending && reason && allowsHold(pending, pane, reason) ? forceBinding(tid, reason, state) : undefined
  const key = JSON.stringify([current, poolId, generation, state?.state, state?.sinceMs, reason, pane.cwd, binding])
  if (entry.accountStamp?.key !== key || entry.accountStamp.pending !== pending)
    entry.accountStamp = { key, pending, token: random() }
  if (pending && (pending.leafId !== pane.id || pending.generation !== generation || pending.agentId !== agentId ||
      pending.sessionId !== session || pending.from !== accountId)) return
  const failure = error[tid]
  const problem = pane.unverifiedSession ? 'unverified' : failure && poolErrorClass(failure)
  return {
    current, revision: entry.accountStamp.token, pooled: poolId !== undefined,
    ...panePool(pane),
    // Without a conversation the desktop restarts immediately, bypassing
    // scheduler holds. Never take that shortcut from a phone.
    canSwitch: !!session && generation !== undefined,
    recovery: recovery?.[tid],
    failed: failure ? true : undefined,
    problem: problem && Object.hasOwn(switchProblems, problem) ? problem as keyof typeof switchProblems : undefined,
    pending: pending && { target: handle(pending.to), canForce: binding ? true : undefined,
      hold: reason && Object.hasOwn(switchReasons, reason) ? reason : undefined },
  }
}

const fields = new Set(['id', 'op', 'workspaceId', 'paneId', 'generation', 'action', 'accountRevision', 'agent', 'account'])

const poolFields: Partial<Record<Request['op'], string[]>> = {
  'pool.join': ['pool', 'poolRevision'], 'pool.leave': [], 'pool.rotate': ['rotate', 'account'],
}

/** Join, leave or steer the pane's pool, as the desktop's account menu does. */
export async function changePool(
  q: Request, leaf: LeafNode, cwd: string, view: PaneAccountState, guard: () => void,
) {
  const { id, op, agent } = q
  const extra = poolFields[op] ?? fail()
  if (agent !== leaf.agentId || agent !== 'claude-code' ||
      Object.keys(q).some(k => !extra.includes(k) && (k === 'account' || !fields.has(k)))) fail()
  const { setPanePool } = useAppStore.getState()
  if (op === 'pool.leave') {
    if (!view.pooled || !setPanePool(leaf.id, undefined).joined) fail()
    return { id }
  }
  if (op === 'pool.rotate') {
    rotatePane(q, leaf)
    return { id }
  }
  const poolId = pickedPool(q)
  if (poolId === leaf.poolId) fail()
  if (poolHas(poolId, leaf.accountId ?? null)) {
    if (!setPanePool(leaf.id, poolId).joined) fail()
    return { id }
  }
  // The pane has to move to one of the pool's accounts first.
  if (!view.canSwitch) return { id, error: 'Send a first message, then choose this pool. The pane must change its account.' }
  const picked = resolvePool(agent, poolId)
  const source = resolveLaunch(agent, view.current)
  await Promise.all([inspectLaunch(cwd, source), inspectLaunch(cwd, picked)])
  if (!await isTerminalAgentAlive(leaf.terminalId)) fail()
  guard()
  // Usage can change which account is next. Only the inspected one may start.
  if (pickedPool(q) !== poolId || resolveLaunch(agent, view.current) !== source ||
      !sameLaunch(picked, resolvePool(agent, poolId))) fail()
  // The pane belongs to the pool from here on, and a pool moves its panes
  // without a phone. A lost connection must not strand it on another account.
  const to = picked.profile?.accountId
  const move = remoteSwitch(leaf, to, () => poolHas(poolId, to ?? null) &&
    useAppStore.getState().workspaces.some(w => findLeaf(w.layout, leaf.id)?.poolId === poolId))
  if (!setPanePool(leaf.id, poolId, to ?? null).joined) fail()
  move(poolId)
  return { id }
}

/** Resolves both profile folders now, so nothing can fail after a pool change. */
function approval(leaf: LeafNode, to: string | undefined, allowed: () => boolean) {
  const { terminalId: tid, agentId, accountId } = leaf
  const directory = (profile?: string) => profile === undefined ? null : profileDirectory(agentId ?? '', profile) || undefined
  const from = directory(accountId)
  const target = directory(to)
  if (from === undefined || target === undefined) fail()
  const profiles = { from, to: target }
  return {
    profiles,
    // Renaming an account is fine. Removing or replacing its profile is not.
    authorized: () => allowed() && directory(accountId) === from && directory(to) === target &&
      getTerminalAccountId(tid) === accountId && getTerminalAgentId(tid) === agentId &&
      getTerminalStatus(tid).kind === 'running',
  }
}

function remoteSwitch(leaf: LeafNode, to: string | undefined, allowed: () => boolean) {
  const remote = approval(leaf, to, allowed)
  return (poolId?: string) => poolId === undefined
    ? requestAccountSwitch(leaf.terminalId, to, remote)
    : requestAccountSwitch(leaf.terminalId, to, remote, poolId)
}

const PICK_RECONNECT_MS = 5 * 60_000

// Capture both local login identities before queuing so the scheduler and
// native transfer can check them even after the wire handles are gone.
async function fixedPick(leaf: LeafNode, cwd: string, agentId: string, to: string | undefined) {
  const row = { agentId, cwd, sessionId: leaf.sessionId ?? leaf.resumeSessionId ?? fail(),
    fromAccountId: leaf.accountId, accountId: to, moved: true }
  const bindings = await bindResumeTransfers([row], useAgentAccountsStore.getState).catch(fail)
  return bindings.get(row)?.canCommit ?? fail()
}

export async function switchAccount(
  q: Request, leaf: LeafNode, cwd: string, view: PaneAccountState, guard: () => void,
  active: () => boolean, samePane: () => boolean,
) {
  const { agent, account, id } = q
  const { terminalId: tid } = leaf
  const force = q.op === 'account.force'
  if (!view.canSwitch || agent !== leaf.agentId || !valid(account) ||
      Object.keys(q).some(k => !fields.has(k) && !(force && k === 'confirmed'))) fail()
  if (force && (!view.pending?.canForce || q.confirmed !== true)) fail()
  const target = resolveLaunch(agent, account)
  const source = resolveLaunch(agent, view.current)
  const to = target.profile?.accountId
  const cancel = q.op === 'account.cancel'
  if (cancel || force ? view.pending?.target !== account : account === view.current || account === view.pending?.target) fail()
  if (!cancel) await Promise.all([inspectLaunch(cwd, source), inspectLaunch(cwd, target)])
  const bound = !cancel && !force ? await fixedPick(leaf, cwd, source.agentId, to) : undefined
  if (!await isTerminalAgentAlive(tid)) fail()
  guard()
  if (resolveLaunch(agent, account) !== target || resolveLaunch(agent, view.current) !== source) fail()
  if (force) {
    const pending = usePendingSwitchStore.getState().byId[tid]
    const hold = view.pending?.hold
    if (!pending || pending.to !== to || (hold !== 'draft' && hold !== 'subagents' && hold !== 'background') ||
        !allowsHold(pending, leaf, hold)) fail()
    const catalog = launchOptions()
    const current = () => forceBinding(tid, hold, useAgentStateStore.getState().byId[tid])
    const binding = current() ?? fail()
    const remote = approval(leaf, to, () => active() && launchOptions() === catalog &&
      (!pending.remote || pending.remote.authorized()) && binding === current())
    if (!confirmRemoteSwitch(pending, { ...remote, allowHold: hold })) fail()
  } else if (cancel) cancelAccountSwitch(tid)
  else {
    if (!bound?.() || !samePane()) fail()
    const revision = pickRevision()
    const accepted = Date.now()
    const started = performance.now()
    const move = remoteSwitch(leaf, to, () => {
      // The original live controller can keep waiting. Reconnecting never
      // renews this deadline, even if the same phone comes back.
      const age = Date.now() - accepted
      const recent = age >= 0 && age < PICK_RECONNECT_MS && performance.now() - started < PICK_RECONNECT_MS
      return (active() || recent) && samePane() && revision === pickRevision() && bound()
    })
    if (view.pooled && !useAppStore.getState().setPanePool(leaf.id, undefined).joined) fail()
    move()
  }
  return { id }
}
