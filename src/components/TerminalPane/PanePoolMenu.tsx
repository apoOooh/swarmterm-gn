import { useEffect, useReducer } from 'react'
import { Check } from 'lucide-react'
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu'
import { accountLabel, defaultAccountLabel } from '@/lib/agent-accounts'
import { accountUsageKey } from '@/lib/account-usage'
import { LIMITED_HOLD_MAX_MS } from '@/lib/account-switch'
import { MANAGED_LABEL } from '@/lib/policy'
import { menuNextTarget, noTargetReason, noTargetText, phaseChip, poolMenuModel, usageCompact, type PhaseChip } from '@/lib/pool-ui'
import type { PoolRotation } from '@/lib/pool-rotation'
import { poolReasonText } from '@/lib/pool-reason'
import type { AccountPool } from '@/tauri/accounts'
import { collectLeaves } from '@/lib/layout-tree'
import { useAppStore } from '@/store/app-store'
import { currentMemberLookup, useAccountPoolStore } from '@/store/account-pool-store'
import { useAccountUsageStore } from '@/store/account-usage-store'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { usePendingSwitchStore } from '@/store/pending-switch-store'
import { useSubagentStore } from '@/store/subagent-store'
import { runningSubagents } from '@/lib/subagent-count'
import { getTerminalGeneration } from '@/lib/terminal-registry'
import { usePolicyStore } from '@/store/policy-store'
import { usePoolRotationStore } from '@/store/pool-rotation-store'
import { isPoolSwitchLimited } from './account-switch-runtime'

/**
 * Pool part of the pane header (SWA-116). Reads the pool, the rotation entry
 * the runtimes (SWA-113/114/115) keep, and the usage sample; never moves a
 * phase itself — the menu only calls the rotation store's actions.
 */
export interface PanePoolView {
  pool?: AccountPool
  rotation?: PoolRotation
  chip?: PhaseChip
  /** `5h 72% · 7d 40%`, absent without a live sample. */
  usage?: string
}

export function usePanePoolView(terminalId: string, poolId: string | undefined, agentId: string, accountId: string | undefined): PanePoolView {
  const pool = useAccountPoolStore(s => (!s.loaded || poolId === undefined ? undefined : s.pools.find(p => p.id === poolId)))
  const rotation = usePoolRotationStore(s => s.byId[terminalId])
  const sample = useAccountUsageStore(s => s.byAccount[accountUsageKey(agentId, accountId)])
  const login = useAgentAccountsStore(s => s.statuses[accountUsageKey(agentId, accountId)]?.state)
  const pending = usePendingSwitchStore(s => (s.byId[terminalId]?.source === 'pool' ? s.byId[terminalId] : undefined))
  const hold = usePendingSwitchStore(s => (s.byId[terminalId]?.source === 'pool' ? s.hold[terminalId] ?? null : null))
  const subagentEntry = useSubagentStore(s => s.byId[terminalId])
  const now = Date.now()
  const forcedAt = pending !== undefined && isPoolSwitchLimited(pending) ? pending.queuedAt + LIMITED_HOLD_MAX_MS : undefined
  // The "forced in N min" countdown needs a re-render while it runs.
  const [, tick] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    if (forcedAt === undefined && !sample) return
    const id = window.setInterval(tick, 30_000)
    return () => window.clearInterval(id)
  }, [forcedAt, sample])
  const pooled = pool !== undefined && agentId === 'claude-code'
  return {
    pool: pooled ? pool : undefined,
    rotation: pooled ? rotation : undefined,
    chip: pooled ? phaseChip(rotation, now, { hold, forcedAt, subagents: runningSubagents(subagentEntry, getTerminalGeneration(terminalId), now) }) : undefined,
    usage: (!login || login === 'connected') && (agentId === 'claude-code' || agentId === 'codex') ? usageCompact(sample, now) : undefined
  }
}

export const PHASE_TONE_CLASS: Record<PhaseChip['tone'], string> = {
  // VS Code `editorWarning.foreground`, as the context chip uses.
  amber: 'border-[#CCA700] text-[#CCA700]',
  primary: 'border-primary text-primary',
  muted: 'border-border text-muted-foreground'
}

interface PoolMenuItemsProps {
  terminalId: string
  accountId?: string
  view: PanePoolView
  onPoolChange?: (poolId?: string) => void
}

/** The "Pools" group of a Claude Code pane's account menu. */
export function PoolMenuItems({ terminalId, accountId, view, onPoolChange }: PoolMenuItemsProps): React.ReactElement | null {
  const pools = useAccountPoolStore(s => s.pools)
  const loaded = useAccountPoolStore(s => s.loaded)
  // This menu is mounted only while open. A different member can change
  // the named destination without changing the current pane's usage.
  useAccountUsageStore(s => s.byAccount)
  useAgentAccountsStore(s => s.statuses)
  useAccountPoolStore(s => s.blocks)
  const [, tick] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    const id = window.setInterval(tick, 1000)
    return () => window.clearInterval(id)
  }, [])
  const accounts = useAgentAccountsStore(s => s.accounts)
  // Pools hold Claude Code profiles only, so the default member is Claude's.
  const defaultName = defaultAccountLabel('claude-code', useAgentAccountsStore(s => s.defaultNames))
  const pending = usePendingSwitchStore(s => s.byId[terminalId])
  const locked = usePolicyStore(s => s.policy.disableAccountPool)
  const unverified = useAppStore(s => s.workspaces.some(w => collectLeaves(w.layout).some(l => l.terminalId === terminalId && l.unverifiedSession)))
  const { pool, rotation } = view
  if (!loaded || (pools.length === 0 && pool === undefined)) return null
  const now = Date.now()
  const lookup = pool && currentMemberLookup(pool)
  const next = pool && lookup && menuNextTarget(pool, accountId ?? null, rotation, lookup, now)
  const model = poolMenuModel(rotation, pending, locked, next !== undefined, !unverified)
  // A pooled pane whose runtime has not created the entry yet still gets
  // "Leave pool"; the rotation items wait for the entry.
  const leaveVisible = pool !== undefined
  const rotationStore = usePoolRotationStore.getState()
  const nextName = next === undefined ? undefined : accountLabel(next ?? undefined, accounts, defaultName)
  // SWA-119: a greyed item without a target says why (left account, skip, full pool).
  const reason = pool && lookup && next === undefined ? noTargetReason(pool, accountId ?? null, rotation, lookup, now) : undefined
  const why = reason && noTargetText(reason, m => accountLabel(m ?? undefined, accounts, defaultName), now)
  return <>
    <DropdownMenuSeparator />
    <div className="px-2 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Pools{locked && ` — ${MANAGED_LABEL}`}</div>
    {rotation?.reason && rotation.poolId === pool?.id &&
      <div className="max-w-64 px-2 py-1 text-xs text-muted-foreground">{poolReasonText(rotation.reason)}</div>}
    {pools.map(p => <DropdownMenuItem key={p.id} disabled={!model.pick.enabled} onSelect={() => { if (p.id !== pool?.id) onPoolChange?.(p.id) }}>
      <Check className={pool?.id === p.id ? 'h-3.5 w-3.5' : 'h-3.5 w-3.5 opacity-0'} />{p.name}
    </DropdownMenuItem>)}
    {leaveVisible && <DropdownMenuItem onSelect={() => onPoolChange?.(undefined)}>Leave pool</DropdownMenuItem>}
    {model.switchNow.visible && <DropdownMenuItem disabled={!model.switchNow.enabled} onSelect={() => { if (next !== undefined && useAccountPoolStore.getState().pools.includes(pool!)) rotationStore.switchNow(terminalId, next) }}>
      {nextName ? `Switch now to ${nextName}` : why ? `Switch now — ${why}` : 'Switch now'}
    </DropdownMenuItem>}
    {model.skip.visible && <DropdownMenuItem disabled={!model.skip.enabled} onSelect={() => rotationStore.skipTarget(terminalId, next)}>
      {nextName ? `Skip ${nextName}` : why ? `Skip — ${why}` : 'Skip next account'}
    </DropdownMenuItem>}
    {model.pause.visible && <DropdownMenuItem onSelect={() => rotationStore.setPaused(terminalId, model.pause.mode === 'pause')}>
      {model.pause.mode === 'pause' ? 'Pause rotation' : 'Resume rotation'}
    </DropdownMenuItem>}
    {model.cancelWait.visible && <DropdownMenuItem onSelect={() => rotationStore.cancelWait(terminalId)}>Cancel wait</DropdownMenuItem>}
  </>
}
