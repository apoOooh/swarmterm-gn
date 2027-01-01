import { blockKey, memberAvailability, weeklyThreshold } from '@/lib/account-pool'
import {
  acknowledgePoolRisk, POOL_WEEKLY_THRESHOLD_DEFAULT, poolRiskAcknowledged, validateDraft, type PoolMember,
} from '@/lib/account-pool-edit'
import type { LeafNode } from '@/lib/layout-tree'
import { menuNextTarget, noTargetReason, noTargetText, phaseChip, poolMenuModel } from '@/lib/pool-ui'
import { runningSubagents } from '@/lib/subagent-count'
import { getTerminalGeneration } from '@/lib/terminal-registry'
import { currentMemberLookup, useAccountPoolStore } from '@/store/account-pool-store'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { usePendingSwitchStore } from '@/store/pending-switch-store'
import { usePolicyStore } from '@/store/policy-store'
import { usePoolRotationStore } from '@/store/pool-rotation-store'
import { useSubagentStore } from '@/store/subagent-store'
import type { AccountPool } from '@/tauri/accounts'
import { random, valid } from './channel'
import { displayAlias } from './alias'
import { launchOptions, resolveLaunch } from './launch'
import { fail, MAX_ALIAS_LENGTH, type LaunchPools, type PaneRotation, type Request, type Response } from './protocol'

const AGENT = 'claude-code'
type Entry = { handle: string; revision: string; content: string }
const entries = new Map<string, Entry>()
const memberKeys = new Map<PoolMember, string>()

// Account handles change with every rename and connection, and a rename can
// give one account's old name to another. An open editor needs neither.
function memberKey(member: PoolMember) {
  const key = memberKeys.get(member) ?? random()
  memberKeys.set(member, key)
  return key
}

/** Another phone must not reuse what an earlier one was shown. The same phone
 * keeps its handles over a reconnect, so an open editor can still be saved. */
export function clearPools() {
  entries.clear()
  memberKeys.clear()
}

/** Still allowed, and still a pool of this account. */
export function poolHas(id: string, member: PoolMember) {
  return !!current().find(p => p.id === id)?.members.includes(member)
}

function current(): AccountPool[] {
  const { pools, error, loaded } = useAccountPoolStore.getState()
  return loaded && error === null && !usePolicyStore.getState().policy.disableAccountPool ? pools : []
}

// The handle names a pool for as long as it exists. The revision changes with
// its content, so an edit or a join never applies to a pool the phone has not seen.
function entryFor(pool: AccountPool): Entry {
  const content = JSON.stringify([pool.name, pool.members, pool.threshold, weeklyThreshold(pool), pool.whenExhausted])
  const known = entries.get(pool.id)
  if (known?.content === content) return known
  const entry = { handle: known?.handle ?? random(), revision: random(), content }
  entries.set(pool.id, entry)
  return entry
}

function find(handle: unknown, revision?: unknown): AccountPool {
  if (!valid(handle)) fail()
  const pool = current().find(p => entries.get(p.id)?.handle === handle) ?? fail()
  if (revision !== undefined && entryFor(pool).revision !== revision) fail()
  return pool
}

function accountHandles() {
  const rows = launchOptions().find(row => row.agent === AGENT)?.accounts ?? []
  return new Map<PoolMember, { id: string; name: string }>(
    rows.map(row => [resolveLaunch(AGENT, row.id).profile?.accountId ?? null, row]))
}

function shownName(pool: AccountPool, index: number) {
  const ids = [pool.id, ...useAgentAccountsStore.getState().accounts.map(a => a.id)].map(id => id.toLowerCase())
  return displayAlias(pool.name, ids) ?? 'Pool ' + (index + 1)
}

export function poolCatalog(): LaunchPools | undefined {
  if (!useAccountPoolStore.getState().loaded || useAccountPoolStore.getState().error !== null) return
  if (usePolicyStore.getState().policy.disableAccountPool) return { locked: true, pools: [] }
  const handles = accountHandles()
  if (!handles.size) return
  const now = Date.now()
  const { blocks } = useAccountPoolStore.getState()
  const pools = current().map((pool, i) => {
    const { handle, revision } = entryFor(pool)
    const lookup = currentMemberLookup(pool)
    const members = pool.members.flatMap(member => {
      const account = handles.get(member)?.id
      const input = lookup(member)
      if (!account || !input) return []
      const { state, until } = memberAvailability(input, pool, now)
      return [{ account, state, until, blocked: (blocks[blockKey(member)] ?? 0) > now || undefined }]
    })
    return {
      id: handle, revision, name: shownName(pool, i), members, threshold: pool.threshold,
      weeklyThreshold: weeklyThreshold(pool), whenExhausted: pool.whenExhausted,
      // The phone would drop an account that it cannot see.
      partial: members.length !== pool.members.length || undefined,
    }
  })
  const keys = Object.fromEntries([...handles].map(([member, { id }]) => [id, memberKey(member)]))
  const aliases = useAgentAccountsStore.getState().accounts.flatMap(a => {
    const row = a.aliasesDefault && handles.get(a.id)
    return row ? [row.id] : []
  })
  return { pools, keys, separateThresholds: true, aliases: aliases.length ? aliases : undefined,
    risk: (!pools.length && !poolRiskAcknowledged(localStorage)) || undefined }
}

/** Same rules as the desktop's pane menu, with handles for the phone. */
function rotationOf(leaf: LeafNode, pool: AccountPool) {
  const { terminalId: tid } = leaf
  const now = Date.now()
  const rotation = usePoolRotationStore.getState().byId[tid]
  const { byId, hold } = usePendingSwitchStore.getState()
  const pending = byId[tid]
  const from = leaf.accountId ?? null
  const lookup = currentMemberLookup(pool)
  const next = menuNextTarget(pool, from, rotation, lookup, now)
  return {
    rotation, next, model: poolMenuModel(rotation, pending, false, next !== undefined, !leaf.unverifiedSession),
    chip: phaseChip(rotation, now, {
      hold: pending?.source === 'pool' ? hold[tid] ?? null : null,
      subagents: runningSubagents(useSubagentStore.getState().byId[tid], getTerminalGeneration(tid), now),
    }),
    reason: next === undefined ? noTargetReason(pool, from, rotation, lookup, now) : undefined, now,
  }
}

export function panePool(leaf: LeafNode): { pool?: string; rotation?: PaneRotation } {
  const pool = leaf.agentId === AGENT ? current().find(p => p.id === leaf.poolId) : undefined
  if (!pool) return {}
  const { rotation, next, model, chip, reason, now } = rotationOf(leaf, pool)
  const cause = rotation?.poolId === pool.id && rotation.reason
  const handles = accountHandles()
  return {
    pool: entryFor(pool).handle,
    rotation: rotation && {
      status: chip?.label, detail: chip?.title,
      reason: cause ? { window: cause.window, threshold: cause.threshold, pct: cause.pct, resetsAt: cause.resetsAt } : undefined,
      next: next === undefined ? undefined : handles.get(next)?.id,
      noNext: reason && noTargetText(reason, m => handles.get(m)?.name ?? 'An account', now),
      canSwitch: (next !== undefined && handles.has(next) && model.switchNow.visible && model.switchNow.enabled) || undefined,
      canSkip: (next !== undefined && handles.has(next) && model.skip.visible && model.skip.enabled) || undefined,
      paused: rotation.paused || undefined,
      waiting: model.cancelWait.visible || undefined,
    },
  }
}

/** Runs one entry of the pane menu, if the PC would offer the same one now. */
export function rotatePane(q: Request, leaf: LeafNode) {
  const pool = current().find(p => p.id === leaf.poolId) ?? fail()
  const { next, model } = rotationOf(leaf, pool)
  const store = usePoolRotationStore.getState()
  const { terminalId: tid } = leaf
  // The phone confirmed a move to, or past, one named account.
  function named() {
    if (next === undefined || !valid(q.account) || accountHandles().get(next)?.id !== q.account) fail()
  }
  if (q.rotate !== 'switch' && q.rotate !== 'skip' && q.account !== undefined) fail()
  switch (q.rotate) {
    case 'switch':
      named()
      if (!model.switchNow.visible || !model.switchNow.enabled) fail()
      return store.switchNow(tid, next)
    case 'skip':
      named()
      if (!model.skip.visible || !model.skip.enabled) fail()
      return store.skipTarget(tid, next)
    case 'pause':
    case 'resume':
      if (!model.pause.visible || model.pause.mode !== q.rotate) fail()
      return store.setPaused(tid, q.rotate === 'pause')
    case 'cancel-wait':
      if (!model.cancelWait.visible) fail()
      return store.cancelWait(tid)
    default:
      fail()
  }
}

/** The pool a phone picked for a pane or a new session. */
export function pickedPool(q: Request) {
  if (!valid(q.poolRevision)) fail()
  const pool = find(q.pool, q.poolRevision)
  const handles = accountHandles()
  if (pool.members.some(member => !handles.has(member) || !currentMemberLookup(pool)(member))) fail()
  return pool.id
}

const FIELDS: Partial<Record<Request['op'], string[]>> = {
  'pool.save': ['pool', 'poolRevision', 'name', 'members', 'threshold', 'weeklyThreshold', 'whenExhausted', 'confirmed'],
  'pool.delete': ['pool', 'poolRevision'],
  'pool.unblock': ['pool', 'poolRevision', 'account'],
}

const CHANGED = 'The pool or an account changed on the PC. Go back and open the pool again.'

/** Settings → Accounts → Pools. Rust checks the policy and the pool again. */
export async function managePools(q: Request, active: () => boolean): Promise<Response> {
  const { id, op } = q
  const allowed = FIELDS[op] ?? fail()
  if (Object.keys(q).some(k => k !== 'id' && k !== 'op' && !allowed.includes(k))) fail()
  if (usePolicyStore.getState().policy.disableAccountPool || useAccountPoolStore.getState().error !== null) fail()
  const names = q.pool !== undefined || q.poolRevision !== undefined
  if (names ? !valid(q.pool) || !valid(q.poolRevision) : op !== 'pool.save') fail()
  await Promise.all([useAccountPoolStore.getState().refresh(), useAgentAccountsStore.getState().refresh()])
  if (!active() || !useAccountPoolStore.getState().loaded || useAgentAccountsStore.getState().error !== null) fail()
  // Look again: the PC may have changed the pool meanwhile.
  const pool = names ? current().find(p => {
    const { handle, revision } = entryFor(p)
    return handle === q.pool && revision === q.poolRevision
  }) : undefined
  if (names && !pool) return { id, error: CHANGED }
  const store = useAccountPoolStore.getState()
  const members = new Map([...accountHandles()].map(([member, row]) => [row.id, member] as const))
  if (op === 'pool.delete') {
    await store.remove(pool!.id)
    return { id }
  }
  if (op === 'pool.unblock') {
    const member = members.get(q.account ?? '')
    if (member === undefined || !pool!.members.includes(member)) fail()
    await store.setBlock(member, undefined)
    return { id }
  }
  if (!Array.isArray(q.members) || typeof q.name !== 'string') fail()
  const { accounts } = useAgentAccountsStore.getState()
  const chosen = q.members.flatMap(handle => members.has(handle) ? [members.get(handle)!] : [])
  if (chosen.length !== q.members.length) return { id, error: CHANGED }
  // Saving would silently drop an account that the phone was not shown.
  if (pool?.members.some(m => ![...members.values()].includes(m))) fail()
  // A name the phone cannot see in full comes back as its placeholder.
  const shown = pool && shownName(pool, current().indexOf(pool))
  const name = pool && q.name === shown ? pool.name : q.name.trim()
  if (name !== pool?.name && displayAlias(name, []) === undefined)
    return { id, error: 'Use at most ' + MAX_ALIAS_LENGTH + ' letters, numbers, spaces and . _ ( ) \' - in the name, ' +
      'starting with a letter or number. It must not look like a key or an ID.' }
  const draft = {
    id: pool?.id, name, members: chosen, threshold: q.threshold as number, whenExhausted: q.whenExhausted!,
    // Older phones can rename or reorder without changing the weekly setting.
    weeklyThreshold: q.weeklyThreshold === undefined
      ? pool?.weeklyThreshold ?? POOL_WEEKLY_THRESHOLD_DEFAULT : q.weeklyThreshold,
  }
  const problem = validateDraft(draft, accounts)
  if (problem) return { id, error: problem }
  if (!pool && !current().length && !poolRiskAcknowledged(localStorage)) {
    if (q.confirmed !== true) fail()
    acknowledgePoolRisk(localStorage)
  }
  await store.save({ ...draft, expected: pool, provider: AGENT })
  return { id }
}
