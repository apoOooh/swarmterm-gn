import { useState } from 'react'
import { ArrowDown, ArrowUp, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { accountLabel, defaultAccountLabel } from '@/lib/agent-accounts'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import {
  POOL_NAME_MAX, POOL_THRESHOLD_MAX, POOL_THRESHOLD_MIN, addMember, eligibleMembers, moveMember, removeMember, validateDraft,
  type PoolDraft
} from '@/lib/account-pool-edit'
import type { AgentAccount } from '@/tauri/accounts'

interface PoolEditorProps {
  initial: PoolDraft
  accounts: AgentAccount[]
  busy: boolean
  onSave: (draft: PoolDraft) => void
  onCancel: () => void
}

/**
 * Create / edit one pool (SWA-116). Order matters — a pane moves to the next
 * member after its current one — so members get up/down buttons rather than
 * drag and drop (no dnd-kit focus trouble inside Settings).
 */
export function PoolEditor({ initial, accounts, busy, onSave, onCancel }: PoolEditorProps): React.ReactElement {
  const [draft, setDraft] = useState<PoolDraft>(initial)
  const [touched, setTouched] = useState(false)
  const problem = validateDraft(draft, accounts)
  const addable = eligibleMembers(draft.members, accounts)
  // Pools hold Claude Code profiles only, so the default member is Claude's.
  const defaultName = defaultAccountLabel('claude-code', useAgentAccountsStore(s => s.defaultNames))
  const name = (m: string | null): string => accountLabel(m ?? undefined, accounts, defaultName)
  const hasCodex = accounts.some(a => a.agentId === 'codex')

  return <form className="space-y-3 rounded border border-border p-3" aria-label={initial.id ? 'Edit pool' : 'New pool'} onSubmit={e => {
    e.preventDefault()
    setTouched(true)
    if (problem === null) onSave({ ...draft, name: draft.name.trim() })
  }}>
    <label className="block space-y-1 text-sm">
      <span>Name</span>
      <input autoFocus value={draft.name} maxLength={POOL_NAME_MAX} onChange={e => setDraft({ ...draft, name: e.target.value })}
        className="w-full rounded border border-input bg-background p-2 text-sm" />
    </label>

    <div className="space-y-1">
      <div className="text-sm">Accounts, in rotation order</div>
      {draft.members.length === 0 && <p className="text-xs text-muted-foreground">No account yet.</p>}
      <ol className="space-y-1">
        {draft.members.map((m, i) => <li key={m ?? ''} className="flex items-center gap-1 rounded border border-border px-2 py-1 text-sm">
          <span className="w-5 text-xs tabular-nums text-muted-foreground">{i + 1}.</span>
          <span className="min-w-0 flex-1 truncate">{name(m)}</span>
          <Button type="button" size="icon-sm" variant="ghost" aria-label={`Move ${name(m)} up`} disabled={i === 0} onClick={() => setDraft({ ...draft, members: moveMember(draft.members, i, -1) })}><ArrowUp className="h-3.5 w-3.5" /></Button>
          <Button type="button" size="icon-sm" variant="ghost" aria-label={`Move ${name(m)} down`} disabled={i === draft.members.length - 1} onClick={() => setDraft({ ...draft, members: moveMember(draft.members, i, 1) })}><ArrowDown className="h-3.5 w-3.5" /></Button>
          <Button type="button" size="icon-sm" variant="ghost" aria-label={`Remove ${name(m)}`} onClick={() => setDraft({ ...draft, members: removeMember(draft.members, i) })}><X className="h-3.5 w-3.5" /></Button>
        </li>)}
      </ol>
      {addable.length > 0 && <select aria-label="Add account" value="" className="rounded border border-input bg-background px-1 py-1 text-xs"
        onChange={e => { if (e.target.value !== '') setDraft({ ...draft, members: addMember(draft.members, e.target.value === '__default__' ? null : e.target.value) }) }}>
        <option value="">Add account…</option>
        {addable.map(m => <option key={m ?? '__default__'} value={m ?? '__default__'}>{name(m)}</option>)}
      </select>}
      {hasCodex && <p className="text-xs text-muted-foreground">Codex accounts cannot be added to a pool.</p>}
    </div>

    <fieldset className="space-y-1 text-sm">
      <legend>Move on when either limit reaches its threshold</legend>
      {([['threshold', '5-hour'], ['weeklyThreshold', 'Weekly']] as const).map(([field, label]) => (
        <label key={field} className="flex items-center gap-2">
          <span className="w-16">{label}</span>
          <input type="number" min={POOL_THRESHOLD_MIN} max={POOL_THRESHOLD_MAX} step={1}
            value={Number.isNaN(draft[field]) ? '' : draft[field]}
            onChange={e => setDraft({ ...draft, [field]: e.target.valueAsNumber })}
            className="w-16 rounded border border-input bg-background p-1 tabular-nums" aria-label={label + ' threshold in percent'} />
          <span>%</span>
        </label>
      ))}
    </fieldset>

    <fieldset className="space-y-1 text-sm">
      <legend className="mb-1">When every account is used up</legend>
      <label className="flex items-center gap-2">
        <input type="radio" name="when-exhausted" checked={draft.whenExhausted === 'resume'} onChange={() => setDraft({ ...draft, whenExhausted: 'resume' })} className="accent-primary" />
        Wait for the reset and continue
      </label>
      <label className="flex items-center gap-2">
        <input type="radio" name="when-exhausted" checked={draft.whenExhausted === 'notify'} onChange={() => setDraft({ ...draft, whenExhausted: 'notify' })} className="accent-primary" />
        Notify me only
      </label>
    </fieldset>

    {touched && problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
    <div className="flex gap-2">
      <Button type="submit" size="sm" disabled={busy}>Save pool</Button>
      <Button type="button" size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
    </div>
  </form>
}
