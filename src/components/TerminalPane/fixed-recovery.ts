import { blockKey } from '@/lib/account-pool'
import type { PendingSwitch } from '@/lib/account-switch'
import { accountUsageKey } from '@/lib/account-usage'
import { deliverHandoffBrief } from '@/lib/handoff-delivery'
import type { LeafNode } from '@/lib/layout-tree'
import { continuePromptFor } from '@/lib/pool-continue'
import { getKeyEventCount, getTerminalGeneration, getTerminalSpawnId } from '@/lib/terminal-registry'
import { useAccountPoolStore } from '@/store/account-pool-store'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { useAgentStateStore } from '@/store/agent-state-store'
import { usePendingSwitchStore } from '@/store/pending-switch-store'
import { automationInputRevision } from '@/store/terminal-typing-store'
import { poolLog } from '@/tauri/diagnostics'
import { livePoolProcess, nativeRetry } from './pool-runtime-binding'

const pending = usePendingSwitchStore.getState
const revision = (id: string) => automationInputRevision(id, getKeyEventCount(id))
type Recovery = {
  pick: PendingSwitch
  generation: number
  input: number
  expires: number
  session: string
  spawn?: string
  observedAt?: number
  awaitingSession?: boolean
  sending?: boolean
}

/** Separate from pool membership. Only a verified cutoff can arm one
 * continuation, only the replacement PTY can prove it resumed, and only
 * an observed copy made by our own answer may replace its session ID. */
export function fixedRecovery(
  pane: (id: string) => LeafNode | undefined,
  awaitingCopy: (id: string, since: number) => boolean
) {
  const active = new Map<string, Recovery>()
  function finish(r: Recovery, reason: string, attention = false) {
    const id = r.pick.terminalId
    if (active.get(id) !== r) return
    active.delete(id)
    pending().setRecovery(id, attention ? 'attention' : undefined)
    poolLog(id, 'recovery', { reason })
  }
  function valid(r: Recovery) {
    const { terminalId: id, to, binding, leafId } = r.pick
    const leaf = pane(id)
    const accounts = useAgentAccountsStore.getState()
    const login = accounts.statuses[accountUsageKey('claude-code', to)]
    return active.get(id) === r && Date.now() < r.expires && revision(id) === r.input &&
      !!pending().recovery[id] && !pending().byId[id] && leaf?.id === leafId && !leaf.poolId && !leaf.unverifiedSession &&
      leaf.sessionId === r.session && leaf.accountId === to && livePoolProcess(leaf, r.spawn) &&
      getTerminalGeneration(id) === r.generation && !accounts.error &&
      login?.state === 'connected' && !!login.identity && login.identity === binding?.toIdentity &&
      (!to || accounts.accounts.some(a => a.id === to && a.agentId === 'claude-code' &&
        a.configDir === binding.profiles?.to)) &&
      (useAccountPoolStore.getState().blocks[blockKey(to ?? null)] ?? 0) <= Date.now()
  }
  function tick() {
    for (const [id, r] of active) {
      if (!pane(id) || !pending().recovery[id] || pending().byId[id] || revision(id) !== r.input) {
        finish(r, 'superseded')
        continue
      }
      if (Date.now() >= r.expires) {
        finish(r, 'timeout', true)
        continue
      }
      if (r.observedAt === undefined || r.sending) continue
      if (!valid(r)) {
        finish(r, 'binding-changed')
        continue
      }
      const state = useAgentStateStore.getState().byId[id]
      if (state?.state !== 'idle' || r.awaitingSession || awaitingCopy(id, r.observedAt) || nativeRetry(id)) continue
      const ready = () => {
        const now = useAgentStateStore.getState().byId[id]
        return valid(r) && now?.state === 'idle' && now.sinceMs === state.sinceMs &&
          !r.awaitingSession && !awaitingCopy(id, r.observedAt!) && !nativeRetry(id)
      }
      r.sending = true
      pending().setRecovery(id, 'resuming')
      deliverHandoffBrief(id, r.generation, continuePromptFor({ trigger: 'hard-limit', handoffs: 'none' })!, {
        held: () => undefined,
        delivered: () => finish(r, 'submitted'),
        pasted: () => finish(r, 'not-submitted', true),
        failed: () => finish(r, 'not-sent', true)
      }, undefined, { pool: true, valid: ready })
    }
  }
  return {
    tick,
    start(pick: PendingSwitch) {
      const id = pick.terminalId
      if (pick.generation === undefined || !pick.binding?.toIdentity) return
      active.set(id, { pick, session: pick.sessionId, generation: pick.generation + 1,
        expires: Date.now() + 120_000, input: revision(id) })
      pending().setRecovery(id, 'restarting')
      poolLog(id, 'recovery', { reason: 'restarting' })
    },
    session(id: string, spawn: string, session: string, copiedFrom?: string) {
      const r = active.get(id)
      if (!r || r.generation !== getTerminalGeneration(id) || spawn !== getTerminalSpawnId(id)) return
      if (session !== r.session) {
        if (r.spawn !== spawn || copiedFrom !== r.session || r.sending) return finish(r, 'session-changed')
        r.session = session
        r.awaitingSession = false
        poolLog(id, 'recovery', { reason: 'copy-observed' })
      }
      r.spawn = spawn
      r.observedAt ??= Date.now()
    },
    copying(id: string, spawn: string) {
      const r = active.get(id)
      if (r?.spawn !== spawn || !pending().recovery[id]) return
      r.awaitingSession = true
      pending().setRecovery(id, 'copying')
    },
    interrupt(id: string, manual = false) {
      const r = active.get(id)
      if (r) finish(r, manual ? 'manual' : 'working')
      else if (pending().recovery[id] === 'attention') pending().setRecovery(id)
    },
    clear() {
      for (const r of active.values()) finish(r, 'shutdown')
    }
  }
}
