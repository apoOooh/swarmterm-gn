import { cancelAccountSwitch, requestAccountSwitch } from '@/components/TerminalPane/account-switch-runtime'
import type { PendingSwitch } from '@/lib/account-switch'
import { findLeaf, type LeafNode } from '@/lib/layout-tree'
import {
  getTerminalAccountId, getTerminalAgentId, getTerminalGeneration, getTerminalSpawnId, getTerminalStatus,
} from '@/lib/terminal-registry'
import { useAccountPoolStore } from '@/store/account-pool-store'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { useAppStore } from '@/store/app-store'
import { usePendingSwitchStore } from '@/store/pending-switch-store'
import { isTerminalAgentAlive } from '@/tauri/terminal'
import { random, valid } from './channel'
import { inspectLaunch, launchOptions, resolveLaunch, resolvePool, sameLaunch } from './launch'
import { profileDirectory } from './profile'
import { panePool, pickedPool, rotatePane } from './pools'
import { fail, supported, switchReasons, type PaneAccountState, type Request } from './protocol'

export type AccountStamp = { key: string; pending?: PendingSwitch; token: string }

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
  const { byId, hold, error } = usePendingSwitchStore.getState()
  const pending = byId[tid]
  const reason = hold[tid]
  const session = pane.sessionId ?? pane.resumeSessionId
  const generation = getTerminalGeneration(tid)
  const key = JSON.stringify([current, poolId, generation, state?.state, state?.sinceMs, reason, pane.cwd])
  if (entry.accountStamp?.key !== key || entry.accountStamp.pending !== pending)
    entry.accountStamp = { key, pending, token: random() }
  if (pending && (pending.leafId !== pane.id || pending.generation !== generation || pending.agentId !== agentId ||
      pending.sessionId !== session || pending.from !== accountId)) return
  return {
    current, revision: entry.accountStamp.token, pooled: poolId !== undefined,
    ...panePool(pane),
    // Without a conversation the desktop restarts immediately, bypassing
    // scheduler holds. Never take that shortcut from a phone.
    canSwitch: !!session && generation !== undefined,
    failed: error[tid] ? true : undefined,
    pending: pending && { target: handle(pending.to),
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
  const inside = () => useAccountPoolStore.getState().pools
    .find(p => p.id === poolId)?.members.includes(leaf.accountId ?? null)
  if (inside()) {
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
  const { accounts } = useAgentAccountsStore.getState()
  const move = remoteSwitch(leaf, picked.profile?.accountId, () =>
    useAgentAccountsStore.getState().accounts === accounts &&
    useAppStore.getState().workspaces.some(w => findLeaf(w.layout, leaf.id)?.poolId === poolId))
  if (!setPanePool(leaf.id, poolId).joined) fail()
  move()
  return { id }
}

/** Resolves both profile folders now, so nothing can fail after a pool change. */
function remoteSwitch(leaf: LeafNode, to: string | undefined, allowed: () => boolean) {
  const { terminalId: tid, agentId, accountId } = leaf
  const directory = (profile?: string) =>
    profile === undefined ? null : profileDirectory(agentId ?? '', profile) || fail()
  const profiles = { from: directory(accountId), to: directory(to) }
  return () => requestAccountSwitch(tid, to, {
    profiles,
    authorized: () => allowed() &&
      getTerminalAccountId(tid) === accountId && getTerminalAgentId(tid) === agentId &&
      getTerminalStatus(tid).kind === 'running',
  })
}

export async function switchAccount(
  q: Request, leaf: LeafNode, cwd: string, view: PaneAccountState, guard: () => void, active: () => boolean,
) {
  const { agent, account, id } = q
  const { terminalId: tid } = leaf
  if (!view.canSwitch || agent !== leaf.agentId || !valid(account) || Object.keys(q).some(k => !fields.has(k))) fail()
  const target = resolveLaunch(agent, account)
  const source = resolveLaunch(agent, view.current)
  const to = target.profile?.accountId
  const cancel = q.op === 'account.cancel'
  if (cancel ? view.pending?.target !== account : account === view.current || account === view.pending?.target) fail()
  if (!cancel) await Promise.all([inspectLaunch(cwd, source), inspectLaunch(cwd, target)])
  if (!await isTerminalAgentAlive(tid)) fail()
  guard()
  if (resolveLaunch(agent, account) !== target || resolveLaunch(agent, view.current) !== source) fail()
  if (cancel) cancelAccountSwitch(tid)
  else {
    const catalog = launchOptions()
    const move = remoteSwitch(leaf, to, () => active() && launchOptions() === catalog)
    if (view.pooled && !useAppStore.getState().setPanePool(leaf.id, undefined).joined) fail()
    move()
  }
  return { id }
}
