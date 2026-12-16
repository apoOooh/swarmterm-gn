import { useEffect, useState } from 'react'
import { Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { liveBlocks, memberAvailability, type MemberAvailability } from '@/lib/account-pool'
import { acknowledgePoolRisk, draftFromPool, newPoolDraft, poolRiskAcknowledged, type PoolDraft } from '@/lib/account-pool-edit'
import { accountLabel, defaultAccountLabel } from '@/lib/agent-accounts'
import { MANAGED_LABEL } from '@/lib/policy'
import { resumeTime } from '@/lib/pool-ui'
import type { AccountPool } from '@/tauri/accounts'
import { currentMemberLookup, useAccountPoolStore } from '@/store/account-pool-store'
import { useAccountUsageStore } from '@/store/account-usage-store'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { useEdition, usePolicyStore } from '@/store/policy-store'
import { PoolEditor } from './PoolEditor'

/** Shown before the first pool and in the one-time confirmation. Keep in
 *  step with the user guide's "Account pools" terms paragraph. */
const RISK_TEXT = "Anthropic's usage policy may treat using several accounts to get around usage limits as a violation and suspend the accounts involved. Swarmterm only switches between accounts you added yourself; the risk is yours. Usage outside Swarmterm (claude.ai, other machines) is not seen."

const DOT: Record<MemberAvailability['state'] | 'missing', string> = {
  available: 'bg-emerald-500', unknown: 'bg-muted-foreground/40', unavailable: 'bg-red-500', missing: 'bg-red-500'
}

function memberTitle(name: string, v: MemberAvailability | undefined, now: number): string {
  if (v === undefined) return `${name}: profile no longer exists`
  if (v.state === 'available') return `${name}: available`
  if (v.state === 'unknown') return `${name}: usage or login not known yet`
  const why = v.reasons.map(r => ({ login: 'not logged in', blocked: 'limit reached', 'five-hour': '5-hour limit', 'seven-day': 'weekly limit' })[r]).join(', ')
  return `${name}: ${why}${v.until ? `, free again ${resumeTime(v.until, now)}` : ''}`
}

/**
 * Settings → Accounts → Pools (SWA-116). Opt-in: nothing rotates until a
 * pool exists and a pane joins it. The first pool needs a one-time
 * terms-risk confirmation (user decision 2026-12-11, stored locally).
 */
export function AccountPoolsSection({ onShowNotifications }: { onShowNotifications?: () => void }): React.ReactElement {
  const { pools, blocks, error, refresh, save, remove, setBlock } = useAccountPoolStore()
  const accounts = useAgentAccountsStore(s => s.accounts)
  // Pools hold Claude Code profiles only, so the default member is Claude's.
  const defaultName = defaultAccountLabel('claude-code', useAgentAccountsStore(s => s.defaultNames))
  // Re-render the dots when a usage sample or login status lands.
  useAccountUsageStore(s => s.byAccount)
  useAgentAccountsStore(s => s.statuses)
  const locked = usePolicyStore(s => s.policy.disableAccountPool)
  const corp = useEdition() === 'corp'
  const [editing, setEditing] = useState<PoolDraft | undefined>()
  const [confirmRisk, setConfirmRisk] = useState(false)
  const [deleting, setDeleting] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  useEffect(() => { void refresh() }, [refresh])

  const run = (task: () => Promise<unknown>): void => {
    setBusy(true); setFailure(null)
    void task().catch(e => setFailure(String(e))).finally(() => setBusy(false))
  }
  const startCreate = (): void => {
    setFailure(null)
    if (pools.length === 0 && !poolRiskAcknowledged(window.localStorage)) setConfirmRisk(true)
    else setEditing(newPoolDraft())
  }
  const now = Date.now()
  const card = (pool: AccountPool): React.ReactElement => {
    const lookup = currentMemberLookup(pool)
    return <div key={pool.id} className="flex items-center gap-3 rounded border border-border px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">{pool.name}</div>
        <div className="text-xs text-muted-foreground">
          Move on at {pool.threshold}% · {pool.whenExhausted === 'resume' ? 'waits for the reset' : 'notifies only'} when used up
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-2">
          {pool.members.map((m, i) => {
            const input = lookup(m)
            const verdict = input && memberAvailability(input, pool.threshold, now)
            const name = accountLabel(m ?? undefined, accounts, defaultName)
            const title = memberTitle(name, verdict, now)
            return <span key={m ?? ''} className="flex items-center gap-1 text-xs" title={title}>
              <span role="img" aria-label={title} className={`h-2 w-2 rounded-full ${DOT[verdict?.state ?? 'missing']}`} />
              <span className="text-muted-foreground">{i + 1}.</span>{name}
            </span>
          })}
        </div>
        {/* SWA-119: a limit block may be stale (lifted early) or set by a
            misbehaving pane process; only the user clears it. */}
        {liveBlocks(pool.members.filter(m => lookup(m) !== undefined), blocks, now).map(({ member, until }) => {
          const name = accountLabel(member ?? undefined, accounts, defaultName)
          return <div key={`block-${member ?? ''}`} className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
            <span>{name}: limit reached, blocked until {resumeTime(until, now)}</span>
            <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" disabled={busy || locked} aria-label={`Clear limit of ${name}`}
              onClick={() => run(() => setBlock(member, undefined))}>Clear limit</Button>
          </div>
        })}
      </div>
      {deleting === pool.id
        ? <>
          <Button size="sm" variant="destructive" disabled={busy || locked} onClick={() => run(async () => { await remove(pool.id); setDeleting(undefined) })}>Delete</Button>
          <Button size="sm" variant="ghost" onClick={() => setDeleting(undefined)}>Keep</Button>
        </>
        : <>
          <Button size="sm" variant="outline" disabled={busy || locked} onClick={() => { setFailure(null); setEditing(draftFromPool(pool)) }}>Edit</Button>
          <Button size="sm" variant="ghost" disabled={busy || locked} onClick={() => setDeleting(pool.id)}>Delete</Button>
        </>}
    </div>
  }

  return <div className="space-y-1.5" aria-label="Account pools">
    <div className="flex items-center justify-between">
      <h4 className="text-xs font-medium text-muted-foreground">Pools</h4>
      {!editing && !confirmRisk && <Button size="sm" variant="outline" disabled={locked} onClick={startCreate}><Plus className="h-4 w-4" />Create pool</Button>}
    </div>
    {locked && <p className="text-xs font-medium text-amber-500">{corp ? 'Account pools are not available in this edition.' : `Account pools: ${MANAGED_LABEL}`}</p>}
    {(error || failure) && <p role="alert" className="text-sm text-destructive">{failure ?? error}</p>}
    {pools.length === 0 && !editing && !confirmRisk && <div className="space-y-1 rounded border border-dashed border-border p-3 text-xs text-muted-foreground">
      <p>A pool is an ordered list of your Claude Code accounts. A pane in a pool asks the agent to wrap up when its account nears the 5-hour or weekly limit, then continues the same conversation on the next account once the agent is idle.</p>
      <p className="text-amber-500">{RISK_TEXT}</p>
    </div>}
    {confirmRisk && <div role="alertdialog" aria-label="Account pool terms risk" className="space-y-2 rounded border border-amber-500/60 p-3 text-sm">
      <p>{RISK_TEXT}</p>
      <div className="flex gap-2">
        <Button size="sm" onClick={() => { acknowledgePoolRisk(window.localStorage); setConfirmRisk(false); setEditing(newPoolDraft()) }}>I understand, create a pool</Button>
        <Button size="sm" variant="ghost" onClick={() => setConfirmRisk(false)}>Cancel</Button>
      </div>
    </div>}
    {editing && <PoolEditor initial={editing} accounts={accounts} busy={busy}
      onCancel={() => setEditing(undefined)}
      onSave={draft => run(async () => {
        await save({ id: draft.id, name: draft.name, provider: 'claude-code', members: draft.members, threshold: draft.threshold, whenExhausted: draft.whenExhausted })
        setEditing(undefined)
      })} />}
    {pools.map(card)}
    {pools.length > 0 && <p className="text-xs text-muted-foreground">
      Put a pane into a pool from its account menu, or pick the pool when creating a workspace. Notifications for switches and waits:{' '}
      {onShowNotifications ? <button type="button" className="underline hover:text-foreground" onClick={onShowNotifications}>Settings → Notifications</button> : 'Settings → Notifications'}.
    </p>}
  </div>
}
