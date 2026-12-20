import { cancelAccountSwitch, requestAccountSwitch } from '@/components/TerminalPane/account-switch-runtime'
import type { PendingSwitch } from '@/lib/account-switch'
import type { LeafNode } from '@/lib/layout-tree'
import {
  getTerminalAccountId, getTerminalAgentId, getTerminalGeneration, getTerminalSpawnId, getTerminalStatus,
} from '@/lib/terminal-registry'
import { useAppStore } from '@/store/app-store'
import { usePendingSwitchStore } from '@/store/pending-switch-store'
import { isTerminalAgentAlive } from '@/tauri/terminal'
import { random, valid } from './channel'
import { inspectLaunch, launchOptions, resolveLaunch } from './launch'
import { profileDirectory } from './profile'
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
    // Without a conversation the desktop restarts immediately, bypassing
    // scheduler holds. Never take that shortcut from a phone.
    canSwitch: !!session && generation !== undefined,
    failed: error[tid] ? true : undefined,
    pending: pending && { target: handle(pending.to),
      hold: reason && Object.hasOwn(switchReasons, reason) ? reason : undefined },
  }
}

const fields = new Set(['id', 'op', 'workspaceId', 'paneId', 'generation', 'action', 'accountRevision', 'agent', 'account'])

export async function switchAccount(
  q: Request, leaf: LeafNode, cwd: string, view: PaneAccountState, guard: () => void, active: () => boolean,
) {
  const { agent, account, id } = q
  const { terminalId: tid } = leaf
  if (!view.canSwitch || agent !== leaf.agentId || !valid(account) || Object.keys(q).some(k => !fields.has(k))) fail()
  const target = resolveLaunch(agent, account)
  const source = resolveLaunch(agent, view.current)
  const to = target.profile?.accountId
  const directory = (profile?: string) =>
    profile === undefined ? null : profileDirectory(target.agentId, profile) || fail()
  const profiles = { from: directory(leaf.accountId), to: directory(to) }
  const cancel = q.op === 'account.cancel'
  if (cancel ? view.pending?.target !== account : account === view.current || account === view.pending?.target) fail()
  if (!cancel) await Promise.all([inspectLaunch(cwd, source), inspectLaunch(cwd, target)])
  if (!await isTerminalAgentAlive(tid)) fail()
  guard()
  if (resolveLaunch(agent, account) !== target || resolveLaunch(agent, view.current) !== source) fail()
  if (cancel) cancelAccountSwitch(tid)
  else {
    if (view.pooled && !useAppStore.getState().setPanePool(leaf.id, undefined).joined) fail()
    const catalog = launchOptions()
    requestAccountSwitch(tid, to, {
      profiles,
      authorized: () => active() && launchOptions() === catalog &&
        getTerminalAccountId(tid) === leaf.accountId && getTerminalAgentId(tid) === agent &&
        getTerminalStatus(tid).kind === 'running',
    })
  }
  return { id }
}
