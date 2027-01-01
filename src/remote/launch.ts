import { splitPaneAccount, type AccountSelection, type PaneAccount } from '@/lib/agent-accounts'
import type { LeafNode } from '@/lib/layout-tree'
import { pickPoolStart, useAccountPoolStore } from '@/store/account-pool-store'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { useAgentAvailabilityStore } from '@/store/agent-availability-store'
import { inspectSavedWorkspace } from '@/tauri/sessions'
import { displayAlias } from './alias'
import { random, valid } from './channel'
import { fail, supported, WORKSPACE_ACCOUNT, type LaunchAgent } from './protocol'

const agents = ['codex', 'claude-code'] as const
// Mirrors the native account store bound. A smaller catalog can hide the winning pool member.
const MAX_PROFILES = 128
type Split = { source: LeafNode; selections?: Record<string, AccountSelection> }
type Choice = {
  agentId: LaunchAgent['agent']
  profile?: PaneAccount
  inherited?: 'source' | 'picked' | AccountSelection['mode']
  revision?: number
}
const handles = new Map<string, Choice>()
let options: LaunchAgent[] | undefined
let revision = 0
let picks = 0
export const pickRevision = () => picks

// Keep handles stable across inventory polls. Invalidate between polls too:
// deleting a profile and adding it back cannot resurrect a pending choice.
export function clearLaunch({ keepPicks = false } = {}) {
  if (!keepPicks) picks++
  revision++
  handles.clear()
  options = undefined
}
useAgentAccountsStore.subscribe((next, prev) => {
  if (next.accounts !== prev.accounts || next.defaultNames !== prev.defaultNames || next.error !== prev.error ||
      (next.statuses !== prev.statuses && Object.entries(prev.statuses).some(([key, status]) =>
        status.identity && next.statuses[key]?.identity !== status.identity)))
    clearLaunch()
})
useAgentAvailabilityStore.subscribe((next, prev) => {
  if (agents.some(id => (next.availability[id] === false) !== (prev.availability[id] === false)))
    clearLaunch()
})

export function launchOptions(): LaunchAgent[] {
  if (options) return options
  const { accounts, defaultNames, error } = useAgentAccountsStore.getState()
  const { availability } = useAgentAvailabilityStore.getState()
  if (error !== null) return []
  const ids = accounts.map(a => a.id.toLowerCase())
  options = agents.filter(id => availability[id] !== false).map(agent => {
    const used = new Set<string>()
    function register(accountId: string | null, base: string) {
      let name = base
      for (let n = 2; used.has(name.toLowerCase()); n++) name = base + ' (' + n + ')'
      used.add(name.toLowerCase())
      const id = random()
      handles.set(id, { agentId: agent, profile: accountId === null ? {} : { accountId } })
      return { id, name }
    }
    const label = displayAlias(defaultNames[agent], ids)
    const first = register(null, label && label.toLowerCase() !== 'default' ? 'Default · ' + label : 'Default')
    used.add('default')
    const rows = accounts.filter(a => a.agentId === agent).slice(0, MAX_PROFILES)
      .map((a, i) => register(a.id, displayAlias(a.name, ids) ?? 'Profile ' + (i + 1)))
    return { agent, accounts: [first, ...rows] }
  })
  return options
}

// Only return a handle already offered for this agent and profile.
export function recentAccount(agent: string, accountId?: string) {
  return launchOptions().find(row => row.agent === agent)?.accounts
    .find(row => handles.get(row.id)?.profile?.accountId === accountId)?.id
}

// Desktop splits deliberately fall back if an old workspace mentions a
// deleted profile or pool. A phone explicitly requesting the workspace
// policy must either get that policy or be asked to choose again.
function workspaceChoice(agentId: LaunchAgent['agent'], { source, selections }: Split): Choice {
  const { accounts, error } = useAgentAccountsStore.getState()
  if (error !== null) fail()
  const selection = selections?.[agentId]
  const profile = splitPaneAccount(agentId, selection, accounts, source, pickPoolStart)
  if (selection?.mode === 'pool') {
    if (profile.poolId !== selection.poolId) fail()
  } else if (selection?.accountId !== undefined) {
    if (profile.accountId !== selection.accountId) fail()
  } else if (source.agentId === agentId &&
      (profile.accountId !== source.accountId || profile.poolId !== source.poolId)) fail()
  if (profile.poolId !== undefined) {
    const state = useAccountPoolStore.getState()
    const pool = state.pools.find(p => p.id === profile.poolId && p.provider === agentId)
    if (state.error !== null || !pool?.members.includes(profile.accountId ?? null)) fail()
  }
  return { agentId, profile, inherited: selection?.mode ?? 'source', revision }
}

/** A new pane in this pool, on the account the desktop would start it on. */
export function resolvePool(agent: string | undefined, poolId: string): Choice {
  if (agent !== 'claude-code' || useAgentAvailabilityStore.getState().availability[agent] === false) fail()
  if (useAgentAccountsStore.getState().error !== null) fail()
  const start = pickPoolStart(poolId) ?? fail()
  return {
    agentId: agent, inherited: 'picked', revision,
    profile: { ...(start.accountId ? { accountId: start.accountId } : {}), poolId },
  }
}

export function resolveLaunch(agent?: string, account?: string, split?: Split): Choice {
  if (!supported(agent) || useAgentAvailabilityStore.getState().availability[agent] === false) fail()
  if (account === undefined) return { agentId: agent }
  if (account === WORKSPACE_ACCOUNT) return workspaceChoice(agent, split ?? fail())
  if (!valid(account)) fail()
  const choice = handles.get(account)
  if (choice?.agentId !== agent) fail()
  return choice
}

// Named handles retain object identity. The workspace policy is recomputed
// at commit because pool ranking can change even without a metadata edit.
export function sameLaunch(first: Choice, current: Choice) {
  return first === current || (first.inherited !== undefined && first.inherited === current.inherited &&
    first.revision === current.revision && first.agentId === current.agentId &&
    first.profile?.accountId === current.profile?.accountId && first.profile?.poolId === current.profile?.poolId)
}

// Check the selected folder and the profile's actual config directory in
// native code. Refresh can invalidate a handle; resolve again at commit.
export async function inspectLaunch(cwd: string, choice: Choice) {
  const { agentId, profile } = choice
  const [inspection] = await Promise.all([
    inspectSavedWorkspace(cwd, [{ cwd, agentId, accountId: profile?.accountId }]),
    useAgentAccountsStore.getState().refresh(),
    useAgentAvailabilityStore.getState().refresh(),
    profile?.poolId ? useAccountPoolStore.getState().refresh() : undefined,
  ]).catch(fail)
  if (profile?.poolId) await useAccountPoolStore.getState().refreshPoolStatuses(profile.poolId, true).catch(fail)
  const pane = inspection.panes[0]
  if (!inspection.rootAvailable || !pane?.directoryAvailable || pane.accountAvailable !== true) fail()
}
