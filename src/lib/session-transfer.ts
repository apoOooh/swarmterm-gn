import type { AccountStatus, AgentAccount } from '@/tauri/accounts'
import type { TransferGuard, TransferProfiles } from './account-switch'
import { accountUsageKey } from './account-usage'

/** Chosen subscription per resume row (SWA-64), keyed like the tick set.
 *  `null` = the default profile; a missing key = where the session already is. */
export type SessionTargets = Readonly<Record<string, string | null>>

export interface ResumePane { agentId: string; sessionId: string; cwd: string; accountId?: string }

/** Re-bind resume panes to their chosen subscription. A moved pane carries
 *  `fromAccountId` so the caller copies the session over before it spawns. */
export function retargetResumePanes<T extends ResumePane>(
  panes: T[],
  targets: SessionTargets,
  keyOf: (pane: T) => string
): (T & { fromAccountId?: string })[] {
  return panes.map(pane => {
    const key = keyOf(pane)
    if (!(key in targets)) return pane
    const accountId = targets[key] ?? undefined
    return accountId === pane.accountId ? pane : { ...pane, accountId, fromAccountId: pane.accountId }
  })
}

export interface MovablePane extends ResumePane { moved: boolean; fromAccountId?: string }

type Inventory = {
  error: string | null
  accounts: AgentAccount[]
  statuses: Record<string, AccountStatus>
  refreshStatus: (agent: AgentAccount['agentId'], id?: string) => Promise<AccountStatus | undefined>
}

/** Freeze the two endpoint logins before any worktree or transfer IO. */
export async function bindResumeTransfers(panes: MovablePane[], read: () => Inventory): Promise<Map<MovablePane, TransferGuard>> {
  const reads = new Map<string, Promise<AccountStatus | undefined>>()
  const snapshots = new Map<MovablePane, TransferGuard>()
  const changed = () => { throw new Error('A session login changed or could not be verified. Check your account choices.') }
  const endpoint = (agent: string, id?: string) => {
    if (agent !== 'claude-code' && agent !== 'codex') return changed()
    const key = accountUsageKey(agent, id)
    const directory = () => id === undefined ? null : read().accounts.find(a => a.id === id && a.agentId === agent)?.configDir
    const path = directory()
    if (path === undefined || read().error) return changed()
    const known = read().statuses[key]?.identity
    const pending = reads.get(key) ?? read().refreshStatus(agent, id)
    reads.set(key, pending)
    return pending.then(status => {
      const identity = status?.identity
      if (!identity || (known && known !== identity)) return changed()
      const current = () => !read().error && path === directory() && read().statuses[key]?.identity === identity
      return { path, identity, current }
    })
  }
  await Promise.all(panes.filter(p => p.moved).map(async p => {
    const [from, to] = await Promise.all([endpoint(p.agentId, p.fromAccountId), endpoint(p.agentId, p.accountId)])
    const canCommit = () => from.current() && to.current()
    if (!canCommit()) return changed()
    snapshots.set(p, { joining: false, canCommit, binding: {
      profiles: { from: from.path, to: to.path }, fromIdentity: from.identity, toIdentity: to.identity,
    } })
  }))
  return snapshots
}

/** Copy every moved resume pane's session into its chosen subscription.
 *  A failed copy keeps that pane on its original subscription, so the
 *  conversation is never dropped; the failures are returned for reporting. */
export async function carryResumePanes(
  panes: MovablePane[],
  transfer: (agentId: string, sessionId: string, from: string | undefined, to: string | undefined, approved?: TransferProfiles, cwd?: string, guard?: TransferGuard) => Promise<boolean>,
  bindings: Map<MovablePane, TransferGuard>
): Promise<{ panes: ResumePane[]; failed: string[] }> {
  const failed: string[] = []
  const out = await Promise.all(panes.map(async row => {
    const { moved, fromAccountId, ...pane } = row
    if (!moved) return pane
    try {
      const guard = bindings.get(row)
      if (!guard?.canCommit()) throw new Error('The session login changed')
      if (!await transfer(pane.agentId, pane.sessionId, fromAccountId, pane.accountId, guard.binding?.profiles, pane.cwd, guard)) throw new Error('Session not found in the source subscription')
      return pane
    } catch (error) {
      failed.push(String(error))
      return { ...pane, accountId: fromAccountId }
    }
  }))
  return { panes: out, failed }
}
