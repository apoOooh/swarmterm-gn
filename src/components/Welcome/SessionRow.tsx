import type { ReactElement } from 'react'
import { AgentIcon } from '@/components/AgentIcon'
import { templateById } from '@/lib/templates'
import { sessionTimeLabel, type AgentSessionEntry } from '@/lib/agent-sessions'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { accountLabel, defaultAccountLabel } from '@/lib/agent-accounts'
import { cn } from '@/lib/utils'
import { useAppStore } from '@/store/app-store'

interface SessionRowProps {
  session: AgentSessionEntry
  terminalId?: string
  conflict?: boolean
  ticked: boolean
  /** True when the 12-pane cap is reached and this row isn't already ticked. */
  disabled: boolean
  onToggle: () => void
  /** Chosen subscription (SWA-64): `null` = default, undefined = unchanged. */
  target?: string | null
  onTargetChange?: (accountId: string | null) => void
}

/** One resumable-session row — shared between the composer's inline list and
 *  the all-sessions dialog so the two can never drift apart visually. */
export function SessionRow({
  session,
  terminalId,
  conflict,
  ticked,
  disabled,
  onToggle,
  target,
  onTargetChange
}: SessionRowProps): ReactElement {
  const accounts = useAgentAccountsStore(s => s.accounts)
  const defaultNames = useAgentAccountsStore(s => s.defaultNames)
  const profiles = accounts.filter(a => a.agentId === session.agentId)
  const source = accountLabel(session.accountId, accounts, defaultAccountLabel(session.agentId, defaultNames))
  const unknown = session.ownerUnknown && target === undefined
  if (terminalId && !ticked) return (
    <button type="button" className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-accent"
      onClick={() => useAppStore.getState().revealTerminal(terminalId)}>
      <AgentIcon template={templateById(session.agentId)} className="h-4 w-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate text-left" title={session.title}>{session.title}</span>
      <span className="text-xs text-primary">Go to pane</span>
    </button>
  )
  return (
    <label
      className={cn(
        'flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent',
        disabled && 'cursor-not-allowed opacity-50'
      )}
    >
      <input
        type="checkbox"
        checked={ticked}
        disabled={disabled || (conflict && !ticked)}
        onChange={onToggle}
        className="h-3.5 w-3.5 shrink-0 accent-primary"
      />
      <AgentIcon template={templateById(session.agentId)} className="h-4 w-4 shrink-0" />
      <span className="min-w-0 flex-1 text-sm text-foreground">
        <span className="block truncate" title={session.title}>{session.title}</span>
        {conflict && <small className="block text-muted-foreground">Already open in another pane</small>}
        {ticked && target !== undefined && target !== (session.accountId ?? null)
          ? <small className="block text-muted-foreground">Opens this history under another account</small>
          : (session.sharedAccounts?.length ?? 0) > 1 &&
            <small className="block text-muted-foreground">Shared history</small>}
      </span>
      {(session.agentId === 'claude-code' || session.agentId === 'codex') && (
        ticked && onTargetChange && (profiles.length > 0 || session.ownerUnknown)
          // A ticked row picks the subscription it resumes under; another
          // one gets a copy of the session first (the original stays).
          ? <select
              aria-label="Open in subscription"
              title="Open in subscription — the session is copied there if it differs"
              value={unknown ? 'choose' : (target === undefined ? session.accountId : target) ?? ''}
              onChange={e => onTargetChange(e.target.value === '' ? null : e.target.value)}
              onClick={e => e.stopPropagation()}
              className="max-w-28 truncate rounded border border-input bg-background px-1 text-xs text-foreground"
            >
              {unknown && <option disabled value="choose">Choose account</option>}
              {(!session.ownerUnknown || session.sharedAccounts?.includes(null)) &&
                <option value="">{defaultAccountLabel(session.agentId, defaultNames)}</option>}
              {profiles.filter(p => !session.ownerUnknown || session.sharedAccounts?.includes(p.id)).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          : <span className="max-w-32 truncate text-xs text-muted-foreground" title={session.ownerUnknown ? 'Choose the launch account after selecting' : source}>
              {session.ownerUnknown ? 'Choose account' : source}
            </span>
      )}
      <span className="shrink-0 text-xs text-muted-foreground">
        {sessionTimeLabel(session.updatedAtMs, Date.now())}
      </span>
    </label>
  )
}
