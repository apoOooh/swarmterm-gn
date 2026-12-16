import type { AgentAccount, DefaultAccountNames } from '@/tauri/accounts'

/** `pool` (SWA-112, Claude only): panes start on the pool's first usable
 *  member and carry the pool id, so the rotation (SWA-114) can move them. */
export type AccountSelection = { mode: 'fixed'; accountId?: string } | { mode: 'pool'; poolId: string }
/** Start account of a new pane in `poolId` (`accountId` undefined = default
 *  profile); `undefined` = unknown pool or no existing member. */
export type PoolPicker = (poolId: string) => { accountId?: string } | undefined
export interface PaneAccount { accountId?: string; poolId?: string }

function pooled(agentId: string, selection: AccountSelection | undefined, pickPool: PoolPicker | undefined): PaneAccount | undefined {
  if (selection?.mode !== 'pool' || agentId !== 'claude-code') return undefined
  const start = pickPool?.(selection.poolId)
  return start && { ...(start.accountId ? { accountId: start.accountId } : {}), poolId: selection.poolId }
}

/** Allocate a profile for each pane from its agent's selection. A pool whose
 *  start cannot be resolved leaves the pane on the default profile, unpooled. */
export function allocatePanes(agentIds: string[], accounts: AgentAccount[], selections: Record<string, AccountSelection>, pickPool?: PoolPicker): PaneAccount[] {
  return agentIds.map(agentId => {
    if (agentId !== 'claude-code' && agentId !== 'codex') return {}
    const selection = selections[agentId]
    if (selection?.mode === 'pool') return pooled(agentId, selection, pickPool) ?? {}
    const profiles = accounts.filter(account => account.agentId === agentId)
    const id = profiles.find(account => account.id === selection?.accountId)?.id
    return id ? { accountId: id } : {}
  })
}
export function allocateAccounts(agentIds: string[], accounts: AgentAccount[], selections: Record<string, AccountSelection>, pickPool?: PoolPicker): (string | undefined)[] {
  return allocatePanes(agentIds, accounts, selections, pickPool).map(pane => pane.accountId)
}
/** Account for a pane split off in a workspace (SWA account-per-workspace).
 *  A fixed workspace account or pool wins; otherwise the split inherits the
 *  source pane's account — and its pool — when it runs the same agent. */
export function splitPaneAccount(
  agentId: string | undefined,
  selection: AccountSelection | undefined,
  accounts: AgentAccount[],
  source: { agentId?: string; accountId?: string; poolId?: string } | undefined,
  pickPool?: PoolPicker
): PaneAccount {
  if (agentId !== 'claude-code' && agentId !== 'codex') return {}
  const pool = pooled(agentId, selection, pickPool)
  if (pool) return pool
  const profiles = accounts.filter(account => account.agentId === agentId)
  const fixed = selection?.mode === 'fixed' ? profiles.find(account => account.id === selection.accountId)?.id : undefined
  if (fixed) return { accountId: fixed }
  if (source?.agentId !== agentId) return {}
  const inherited = profiles.find(account => account.id === source.accountId)?.id
  return { ...(inherited ? { accountId: inherited } : {}), ...(source.poolId && agentId === 'claude-code' ? { poolId: source.poolId } : {}) }
}
export function splitAccountFor(
  agentId: string | undefined,
  selection: AccountSelection | undefined,
  accounts: AgentAccount[],
  source: { agentId?: string; accountId?: string } | undefined
): string | undefined {
  return splitPaneAccount(agentId, selection, accounts, source).accountId
}
/** `<select>` value of a selection in the composer: `''` = default profile. */
export function selectionValue(selection: AccountSelection | undefined): string {
  if (selection?.mode === 'pool') return `__pool__:${selection.poolId}`
  return selection?.accountId ?? ''
}
export function selectionFromValue(value: string): AccountSelection {
  if (value.startsWith('__pool__:')) return { mode: 'pool', poolId: value.slice('__pool__:'.length) }
  return { mode: 'fixed', accountId: value || undefined }
}
/** The per-agent selections worth keeping on a workspace (non-default ones). */
export function workspaceAccountSelections(selections: Record<string, AccountSelection>): Record<string, AccountSelection> | undefined {
  const kept = Object.fromEntries(Object.entries(selections).filter(([, selection]) =>
    selection.mode !== 'fixed' || selection.accountId !== undefined))
  return Object.keys(kept).length > 0 ? kept : undefined
}
/** The label of an agent's default profile: the user's name for it, else "Default". */
export function defaultAccountLabel(agentId: string | undefined, names: DefaultAccountNames): string {
  return (agentId === 'claude-code' || agentId === 'codex' ? names[agentId]?.trim() : undefined) || 'Default'
}
export function accountLabel(accountId: string | undefined, accounts: AgentAccount[], defaultLabel = 'Default'): string {
  return accountId ? accounts.find(account => account.id === accountId)?.name ?? 'Unavailable account' : defaultLabel
}
