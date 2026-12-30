import { useEffect, useState } from 'react'
import { Plus } from 'lucide-react'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { useAccountUsageStore } from '@/store/account-usage-store'
import { useAppStore } from '@/store/app-store'
import { getHomeDir } from '@/tauri/dialog'
import { revealInFileManager } from '@/tauri/links'
import { Button } from '@/components/ui/button'
import { accountUsageKey } from '@/lib/account-usage'
import { templateById } from '@/lib/templates'
import { defaultAccountLabel } from '@/lib/agent-accounts'
import type { AgentAccount } from '@/tauri/accounts'
import { AccountCard } from './AccountCard'
import { AddAccountWizard } from './AddAccountWizard'
import { AccountPoolsSection } from './AccountPoolsSection'
import { getSessionShare, setSessionShare, type SessionShareSettings } from '@/tauri/sessions'

const AGENTS = ['claude-code', 'codex'] as const
const USAGE_POLL_MS = 60_000

export function AccountsPanel({ onLogin, onShowNotifications }: { onLogin: () => void; onShowNotifications?: () => void }): React.ReactElement {
  const { accounts, defaultNames, error, statuses, refresh, refreshStatus, watchLogin, save, remove, renameDefault } = useAgentAccountsStore()
  const usage = useAccountUsageStore(s => s.byAccount)
  const [adding, setAdding] = useState(false)
  // A stored profile by id, or an agent's default profile (no record of its own).
  const [renaming, setRenaming] = useState<({ id: string } | { defaultFor: AgentAccount['agentId'] }) & { name: string } | undefined>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  useEffect(() => { void refresh() }, [refresh])
  const [share, setShare] = useState<SessionShareSettings | undefined>()
  useEffect(() => { void getSessionShare().then(setShare).catch(() => setShare(undefined)) }, [])
  // Moves session folders on disk, so it goes through `run` (busy + error);
  // the reread afterwards shows what actually got stored.
  const changeShare = (next: SessionShareSettings): void => run(async () => {
    try { await setSessionShare(next) } finally { setShare(await getSessionShare()) }
  })
  // Re-check every profile whenever the panel opens or the list changes —
  // logins finished in a pane land here without a manual refresh.
  useEffect(() => {
    for (const agent of AGENTS) void refreshStatus(agent)
    for (const a of accounts) void refreshStatus(a.agentId, a.id)
  }, [accounts, refreshStatus])
  // Codex usage lives in its session logs, so a cheap re-read keeps the open
  // panel current; Claude samples arrive by event and need no polling.
  useEffect(() => {
    const timer = setInterval(() => {
      void refreshStatus('codex')
      for (const a of accounts) if (a.agentId === 'codex') void refreshStatus(a.agentId, a.id)
    }, USAGE_POLL_MS)
    return () => clearInterval(timer)
  }, [accounts, refreshStatus])

  const login = async (agent: AgentAccount['agentId'], accountId?: string): Promise<void> => {
    try {
      const cwd = await getHomeDir()
      useAppStore.getState().createWorkspace({ cwd, terminalCount: 1, agentIds: [agent], accountIds: [accountId], startupCommands: [agent === 'codex' ? 'codex login' : 'claude auth login'] })
      watchLogin(agent, accountId)
      onLogin()
    } catch (error) { setFailure(String(error)) }
  }
  const run = (task: () => Promise<unknown>): void => {
    setBusy(true); setFailure(null)
    void task().catch(error => setFailure(String(error))).finally(() => setBusy(false))
  }
  const card = (agentId: AgentAccount['agentId'], account?: AgentAccount): React.ReactElement => {
    const key = accountUsageKey(agentId, account?.id)
    return <AccountCard key={key} agentName={templateById(agentId).name} name={account?.name ?? defaultAccountLabel(agentId, defaultNames)}
      status={statuses[key]} usage={usage[key]} configDir={account?.configDir}
      onLogin={() => void login(agentId, account?.id)}
      onRename={() => setRenaming(account ? { id: account.id, name: account.name } : { defaultFor: agentId, name: defaultNames[agentId] ?? '' })}
      onShowFolder={account && (() => void revealInFileManager(account.configDir).catch(e => setFailure(String(e))))}
      onRemove={account && (() => run(() => remove(account.id)))} />
  }

  return <section className="space-y-4">
    <div className="flex items-center justify-between">
      <h2 className="text-lg font-semibold">Accounts</h2>
      {!adding && <Button size="sm" onClick={() => { setAdding(true); setFailure(null) }}><Plus className="h-4 w-4" />Add account</Button>}
    </div>
    {(error || failure) && <p role="alert" className="text-sm text-destructive">{failure ?? error}</p>}
    {adding && <AddAccountWizard existing={accounts} busy={busy} onCancel={() => setAdding(false)} onCreate={input => run(async () => {
      // Log into the profile the write returned. Diffing the reread list
      // could come up empty and silently log into the default account.
      const created = await save(input)
      setAdding(false)
      await login(input.agentId, created.id)
    })} />}
    {renaming && <form className="flex gap-2" onSubmit={e => {
      e.preventDefault()
      const name = renaming.name.trim()
      if ('defaultFor' in renaming) { run(async () => { await renameDefault(renaming.defaultFor, name); setRenaming(undefined) }); return }
      const account = accounts.find(a => a.id === renaming.id)
      if (account) run(async () => { await save({ id: account.id, agentId: account.agentId, name, configDir: account.configDir }); setRenaming(undefined) })
    }}>
      <input aria-label="Account name" placeholder={'defaultFor' in renaming ? 'Default' : undefined} autoFocus value={renaming.name} maxLength={80} onChange={e => setRenaming({ ...renaming, name: e.target.value })} className="min-w-0 flex-1 rounded border border-input bg-background p-2 text-sm" />
      <Button type="submit" size="sm" disabled={busy || (!('defaultFor' in renaming) && !renaming.name.trim())}>Save</Button>
      <Button type="button" size="sm" variant="ghost" onClick={() => setRenaming(undefined)}>Cancel</Button>
    </form>}
    {AGENTS.map(agent => <div key={agent} className="space-y-1.5">
      <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{templateById(agent).name}</h3>
      {card(agent)}
      {accounts.filter(a => a.agentId === agent).map(a => card(agent, a))}
      {agent === 'claude-code' && <AccountPoolsSection onShowNotifications={onShowNotifications} />}
    </div>)}
    {share && <div className="space-y-1.5 rounded border border-border p-3">
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={share.claude} disabled={busy} onChange={e => changeShare({ ...share, claude: e.target.checked })} className="h-3.5 w-3.5 accent-primary" />
        Share Claude Code sessions between all subscriptions
      </label>
      <label className={`ml-5 flex items-center gap-2 text-sm ${share.claude ? '' : 'opacity-50'}`}>
        <input type="checkbox" checked={share.includeDefault} disabled={busy || !share.claude} onChange={e => changeShare({ ...share, includeDefault: e.target.checked })} className="h-3.5 w-3.5 accent-primary" />
        Include the Default subscription
      </label>
      <p className="text-xs text-muted-foreground">Every subscription sees and can resume every session. Each profile's session folders are merged into one shared store; the originals are kept as backups. Close panes of the affected subscriptions before switching. Turning it off gives each subscription a full copy. Codex sessions are not shared; move them one at a time with the subscription switch in a pane's title bar or "Open in" when resuming.</p>
    </div>}
    <p className="text-xs text-muted-foreground">Removing a profile leaves its CLI folder on disk. Percentages show usage consumed. Claude Code reports through the mod or status line. For pooled profiles, Swarmterm also uses the local OAuth token to request usage from Anthropic. Codex usage comes from local session logs. Recent readings survive a restart.</p>
  </section>
}
