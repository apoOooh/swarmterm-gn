import { listen } from '@tauri-apps/api/event'
import { memberAvailability } from '@/lib/account-pool'
import { accountUsageKey } from '@/lib/account-usage'
import { useAppStore } from '@/store/app-store'
import { collectLeaves } from '@/lib/layout-tree'
import { observeLimitAlerts, observePoolAlerts } from '@/lib/pool-alerts'
import { getTerminalAccountId, getTerminalSpawnId } from '@/lib/terminal-registry'
import { useAccountUsageStore } from '@/store/account-usage-store'
import { currentMemberLookup, useAccountPoolStore } from '@/store/account-pool-store'
import { refreshClaudeEventLogin, useAgentAccountsStore } from '@/store/agent-accounts-store'
import { usePoolRotationStore } from '@/store/pool-rotation-store'
import { poolEvents, QuotaTracker, type AlertChange } from './alert-events'
import { alertPairing, notifyPhone, registerAlertCatalog, replayAccount, settlePhone, useRemote } from './desktop'
import { launchOptions, resolveLaunch } from './launch'
import { digest } from './protocol'

type Health = { atMs: number; identity: string; terminalId: string; spawnId: string; sessionId: string; event: 'login' | 'billing' }
type Profile = { quota: QuotaTracker; identity?: string; loggedIn?: boolean; sampled?: number; stale?: boolean }
const profiles = new Map<string, Profile>()
const capacities = new Map<string, number>()
const outstanding = new Map<string, { event: string; until: number; key: string }>()
let pairing: string | undefined
const ids = new Map<string, Promise<string>>()

// Stable across restarts of this pairing. Neither the local profile ID nor the
// account label is a routing key. Pairing changes invalidate pending work.
function handle(key: string) {
  const identity = useAgentAccountsStore.getState().statuses[key]?.identity ?? profiles.get(key)?.identity
  const scope = JSON.stringify([key, identity])
  let id = ids.get(scope)
  if (!id) {
    id = digest(JSON.stringify(['remote-alert-v1', pairing, scope]))
    if (ids.size >= 512) ids.clear()
    ids.set(scope, id)
  }
  return id
}

function clear(slot: string) {
  if (outstanding.delete(slot)) settlePhone('account', slot)
}
function emit(key: string, change: AlertChange, slot = key + '/' + change.event, pane = '', ttl = 300_000) {
  if (!pairing || pairing !== alertPairing() || !useAgentAccountsStore.getState().statuses[key]?.identity) return
  const prev = outstanding.get(slot)
  if (prev?.event === change.event && prev.key === key && prev.until > Date.now()) {
    prev.until = Math.min(prev.until, Date.now() + ttl)
    return
  }
  clear(slot)
  const next = { event: change.event, until: Date.now() + ttl, key }
  outstanding.set(slot, next)
  void handle(key).then(account => {
    if (pairing === alertPairing() && outstanding.get(slot) === next)
      notifyPhone('account', slot, { ...change, account }, pane)
  }).catch(() => { if (outstanding.get(slot) === next) clear(slot) })
}

function quota(key: string, change: AlertChange, reset?: number) {
  const slot = key + (change.event.startsWith('five') ? '/five' : '/week')
  if (change.event.endsWith('Reset')) clear(slot)
  if (change.event.endsWith('Warn')) {
    // Each new threshold crossing has a separate wait token.
    if (outstanding.get(slot)?.event.endsWith('Limit')) return
    clear(slot)
  }
  const ttl = change.event.endsWith('Limit') ? 3600_000 : 300_000
  emit(key, change, slot, '', reset ? Math.min(reset - Date.now(), ttl) : ttl)
}

function scan() {
  const current = alertPairing()
  if (current !== pairing) {
    for (const slot of outstanding.keys()) clear(slot)
    profiles.clear()
    ids.clear()
    capacities.clear()
    pairing = current
  }
  if (!pairing) return
  const now = Date.now()
  for (const [slot, entry] of outstanding) if (now >= entry.until) clear(slot)
  const accounts = useAgentAccountsStore.getState()
  if (accounts.error || accounts.isRefreshing()) return
  const known = new Set<string>()
  for (const { agent, accounts: rows } of launchOptions()) for (const row of rows) {
    const key = accountUsageKey(agent, resolveLaunch(agent, row.id).profile?.accountId)
    known.add(key)
    const status = accounts.statuses[key]
    const usage = useAccountUsageStore.getState().byAccount[key]
    const identity = status?.identity
    let p = profiles.get(key)
    if (!p || (identity && p.identity && p.identity !== identity)) {
      for (const [slot, entry] of outstanding) if (entry.key === key) clear(slot)
      profiles.set(key, p = { quota: new QuotaTracker(), identity })
    }
    if (identity) p.identity = identity
    if (status) {
      const connected = status.state === 'connected'
      if (status.state === 'expired' && p.loggedIn) emit(key, { event: 'login' })
      if (connected && p.loggedIn === false) clear(key + '/login')
      p.loggedIn = connected
      if (!connected || status.plan === 'API key') continue
    }
    if (!status?.identity || !usage || usage.identity !== status.identity) continue
    for (const name of ['fiveHour', 'sevenDay'] as const) {
      const reset = usage[name]?.resetsAt
      for (const change of p.quota.observe(name, usage, now)) quota(key, change, reset ? reset * 1000 : undefined)
    }
    // A quiet CLI isn't expected to refresh. Require a failed provider check.
    if (status?.usageError && p.sampled && now - p.sampled > 15 * 60_000 && !p.stale) {
      p.stale = true
      emit(key, { event: 'stale' })
    }
    if (!status?.usageError && usage.at <= now && now - usage.at < 15 * 60_000 && usage.at > (p.sampled ?? 0)) {
      p.sampled = usage.at
      if (p.stale) {
        clear(key + '/stale')
        emit(key, { event: 'fresh' })
        p.stale = false
      }
    }
  }
  for (const key of profiles.keys()) if (!known.has(key)) {
    profiles.delete(key)
    for (const [slot, entry] of outstanding) if (entry.key === key) clear(slot)
  }
  const pools = useAccountPoolStore.getState()
  if (!pools.loaded || pools.error) return
  for (const pool of pools.pools) {
    const lookup = currentMemberLookup(pool)
    const states = pool.members.map(id => {
      const input = lookup(id)
      return input && memberAvailability(input, pool.threshold, now).state
    })
    if (states.some(s => !s || s === 'unknown')) continue
    const count = states.filter(s => s === 'available').length
    const prev = capacities.get(pool.id)
    capacities.set(pool.id, count)
    const slot = 'last/' + pool.id
    if (count !== 1) clear(slot)
    if (prev !== undefined && prev > 1 && count === 1) {
      const key = accountUsageKey(pool.provider, pool.members[states.indexOf('available')] ?? undefined)
      emit(key, { event: 'last' }, slot)
    }
  }
}

export function startAccountAlerts() {
  registerAlertCatalog(async launch => {
    if (!pairing) return
    const { statuses } = useAgentAccountsStore.getState()
    const rows = launch.flatMap(({ agent, accounts }) => accounts.flatMap(row => {
      const key = accountUsageKey(agent, resolveLaunch(agent, row.id).profile?.accountId)
      // Never let a user exclude a handle that will change at the first login check.
      if (!statuses[key]?.identity) return []
      return [handle(key).then(id => ({ id, name: row.name, agent, usage: row.usage }))]
    }))
    const result = await Promise.all(rows)
    if (statuses === useAgentAccountsStore.getState().statuses) return result
  }, () => {
    if (!pairing || pairing !== alertPairing()) return
    for (const [slot, entry] of outstanding)
      if (entry.until > Date.now() && ['fiveLimit','weekLimit','login','billing','exhausted','paused'].includes(entry.event))
        replayAccount(slot)
  })
  // Coalesce refresh bursts without polling providers or changing rotation.
  let pending = false
  const schedule = () => {
    if (pending) return
    pending = true
    queueMicrotask(() => { pending = false; scan() })
  }
  useRemote.subscribe(schedule)
  useAgentAccountsStore.subscribe(schedule)
  useAccountUsageStore.subscribe(schedule)
  useAccountPoolStore.subscribe(schedule)
  window.setInterval(schedule, 30_000)
  schedule()
  observePoolAlerts((tid, e) => {
    const key = accountUsageKey('claude-code', getTerminalAccountId(tid))
    const slot = 'rotation/' + tid
    if (!e) return clear(slot)
    const event = e.kind === 'exhausted' && !e.resumeAt &&
      usePoolRotationStore.getState().get(tid)?.waitMode === 'notify' ? 'paused' : poolEvents[e.kind]
    if (event) emit(key, { event }, slot, tid)
  })
  observeLimitAlerts((id, window, identity, until) => {
    const key = accountUsageKey('claude-code', id)
    if (!alertPairing()) return
    const send = () => {
      if (until <= Date.now() || useAgentAccountsStore.getState().statuses[key]?.identity !== identity) return
      scan()
      profiles.get(key)?.quota.hardLimit(window === 'weekly' ? 'sevenDay' : 'fiveHour', Date.now(), until)
      quota(key, { event: window === 'weekly' ? 'weekLimit' : 'fiveLimit' }, until)
    }
    if (useAgentAccountsStore.getState().statuses[key]?.identity === identity) send()
    else void refreshClaudeEventLogin(id).then(send).catch(() => {})
  })
  void listen<Health>('agent:account-issue', async ({ payload: e }) => {
    if (getTerminalSpawnId(e.terminalId) !== e.spawnId || !['login','billing'].includes(e.event)) return
    const account = getTerminalAccountId(e.terminalId)
    const key = accountUsageKey('claude-code', account)
    if (!alertPairing()) return
    if (useAgentAccountsStore.getState().statuses[key]?.identity !== e.identity)
      await refreshClaudeEventLogin(account).catch(() => {})
    if (getTerminalSpawnId(e.terminalId) !== e.spawnId || getTerminalAccountId(e.terminalId) !== account) return
    if (!e.identity || !Number.isFinite(e.atMs) || Math.abs(Date.now() - e.atMs) > 60_000 ||
        useAgentAccountsStore.getState().statuses[key]?.identity !== e.identity) return
    const leaf = useAppStore.getState().workspaces.flatMap(w => collectLeaves(w.layout)).find(p => p.terminalId === e.terminalId)
    if (!leaf || leaf.agentId !== 'claude-code' || leaf.accountId !== getTerminalAccountId(e.terminalId) ||
        !e.sessionId || e.sessionId !== (leaf.sessionId ?? leaf.resumeSessionId)) return
    emit(key, { event: e.event }, key + '/' + e.event, e.terminalId)
  }).catch(() => {})
}
