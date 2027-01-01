import { useEffect, useState, type ReactElement } from 'react'
import { Folder, FolderSearch, X } from 'lucide-react'
import {
  TEMPLATES,
  DEFAULT_TEMPLATE_ID,
  isTemplateAvailable,
  templateById
} from '@/lib/templates'
import { TERMINAL_COUNTS, layoutSummary } from '@/lib/layout-tree'
import { allocateAgents } from '@/lib/agent-allocation'
import { useAgentAvailabilityStore } from '@/store/agent-availability-store'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { allocatePanes, workspaceAccountSelections, type AccountSelection } from '@/lib/agent-accounts'
import { pickPoolStart, useAccountPoolStore } from '@/store/account-pool-store'
import { useAppStore } from '@/store/app-store'
import { useAgentPrefStore } from '@/store/agent-pref-store'
import { AgentIcon } from '@/components/AgentIcon'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { getHomeDir } from '@/tauri/dialog'
import { pickFolder } from '@/store/folder-picker-store'
import { listWorktrees, createWorktree, ensureRepoWithCommit } from '@/tauri/git'
import { listAgentSessions, verifyResumeSession, verifyResumeTransfer } from '@/tauri/sessions'
import { planWorktreeBranches, provisionWorktrees } from '@/lib/worktree-naming'
import { folderName, VISIBLE_RECENT_ROWS } from '@/lib/recent-folders'
import { useRecentsStore } from '@/store/recents-store'
import { useSetupStatusStore } from '@/store/setup-status-store'
import { codexHookHint, defaultWelcomeFolder, gitInstalled, isBroadFolder, isRepoSubfolder, worktreeOptionNote } from '@/lib/setup-status'
import { visibleSlice, hiddenCount } from '@/lib/list-paging'
import {
  mergeSessions,
  sessionKey,
  openSessions,
  matchingTerminal,
  openSessionKey,
  filterSessions,
  sessionTabCounts,
  SESSION_FILTER_TABS,
  VISIBLE_SESSION_ROWS,
  type AgentSessionEntry,
  type SessionFilter
} from '@/lib/agent-sessions'
import { LayoutPreview } from './LayoutPreview'
import { RecentsDialog } from './RecentsDialog'
import { SessionRow } from './SessionRow'
import { bindResumeTransfers, carryResumePanes, retargetResumePanes, type SessionTargets } from '@/lib/session-transfer'
import { transferAgentSession } from '@/tauri/sessions'
import { SessionsDialog } from './SessionsDialog'
import { SavedWorkspaceCard } from './SavedWorkspaceCard'
import { AgentCountEditor } from './AgentCountEditor'
import { useSavedWorkspacesStore } from '@/store/saved-workspaces-store'
import { useWorkspacePresetsStore } from '@/store/workspace-presets-store'
import { findTemplateByName, fitPresetToCap, withAvailableAgents, withKnownAccounts, type WorkspacePreset } from '@/lib/workspace-presets'

/**
 * Welcome page shown while creating a workspace (or when none exist). A
 * two-panel composer: left column picks a working folder and shows recent
 * folders; right column sets the terminal count via tiles, lets the user
 * assign AI agent quantities via steppers, shows a live layout preview, and
 * has the Create button. Creating a workspace closes Welcome via the store.
 */
export function Welcome(): ReactElement {
  const createWorkspace = useAppStore((s) => s.createWorkspace)
  const folder = useAppStore((s) => s.welcomeFolder)
  const setFolder = useAppStore((s) => s.setWelcomeFolder)
  const recents = useRecentsStore((s) => s.recents)
  const addRecentFolder = useRecentsStore((s) => s.add)
  const removeRecentFolder = useRecentsStore((s) => s.remove)
  const availability = useAgentAvailabilityStore((s) => s.availability)
  const savedWorkspaces = useSavedWorkspacesStore(s => s.entries)
  const codexSessionHooks = useAgentAvailabilityStore(s => s.codexSessionHooks)

  const accounts = useAgentAccountsStore(s => s.accounts)
  const defaults = useWorkspacePresetsStore((s) => s.defaults)
  const templates = useWorkspacePresetsStore((s) => s.templates)
  // The composer starts from the user's workspace defaults (Settings → Workspaces).
  const [initial] = useState(() => useWorkspacePresetsStore.getState().defaults)
  const [templateId, setTemplateId] = useState('')
  const [accountSelections, setAccountSelections] = useState<Record<string, AccountSelection>>(initial.accountSelections)
  const [terminalCount, setTerminalCount] = useState<number>(initial.terminalCount)
  // '' ⇒ follow the Settings default (no per-workspace override).
  const [splitAgent, setSplitAgent] = useState<string>(initial.splitAgent)
  const globalSplitAgent = useAgentPrefStore((s) => s.defaultAgentId)
  // Optimistic seed: the default agents stay assigned until the probe says they're not installed.
  const [counts, setCounts] = useState<Record<string, number>>(initial.agentCounts)

  const [isolateWorktrees, setIsolateWorktrees] = useState(initial.isolateWorktrees)
  // Inline "Save as template" prompt; null ⇒ closed.
  const [templateName, setTemplateName] = useState<string | null>(null)
  const [savedNotice, setSavedNotice] = useState('')
  const [isGitRepo, setIsGitRepo] = useState(false)
  const [repoSubfolder, setRepoSubfolder] = useState(false)
  // A failed `git init`/first commit used to vanish into the console (SWA-83 V4).
  const [submitError, setSubmitError] = useState<string | null>(null)
  const git = gitInstalled(useSetupStatusStore(s => s.status))
  const worktreeNote = worktreeOptionNote({ git, isGitRepo, subfolder: repoSubfolder })
  const [isSubmitting, setIsSubmitting] = useState(false)
  // Optional workspace name; blank ⇒ named after the folder on create.
  const [workspaceName, setWorkspaceName] = useState('')

  const [sessions, setSessions] = useState<AgentSessionEntry[]>([])
  const [scanState, setScanState] = useState<'idle' | 'loading' | 'error'>('idle')
  const [scanRevision, refreshSessions] = useState(0)
  const openPanes = openSessions(useAppStore(s => s.workspaces))
  const [tickedSessions, setTickedSessions] = useState<ReadonlySet<string>>(new Set())
  // "Open in" choice per ticked session (SWA-64); see lib/session-transfer.
  const [sessionTargets, setSessionTargets] = useState<SessionTargets>({})
  const [approved, setApproved] = useState(false)
  const setSessionTarget = (key: string, accountId: string | null): void => {
    setApproved(false)
    setSessionTargets(prev => ({ ...prev, [key]: accountId }))
  }
  const [sessionFilter, setSessionFilter] = useState<SessionFilter>('all')
  const [sessionsDialogOpen, setSessionsDialogOpen] = useState(false)
  // Recents are global, not per-folder, so unlike sessionsDialogOpen this is
  // deliberately NOT reset by the folder-change effect below.
  const [recentsDialogOpen, setRecentsDialogOpen] = useState(false)

  // Home folder, only to warn when it (or a drive root) is picked.
  const [homeDir, setHomeDir] = useState<string | null>(null)
  // Pre-fill the template's folder or the newest recent one on mount, unless
  // a folder is already chosen — never the home folder (SWA-83): a first
  // workspace there watched the whole profile and asked agents to trust it.
  useEffect(() => {
    const fill = (home: string | null): void => {
      if (useAppStore.getState().welcomeFolder !== '') return
      const next = defaultWelcomeFolder(initial.folder, useRecentsStore.getState().recents, home)
      if (next !== '') setFolder(next)
    }
    void getHomeDir().then((home) => {
      setHomeDir(home)
      fill(home)
    }).catch((e) => {
      console.warn('Welcome: home directory unavailable:', e)
      fill(null)
    })
  }, [setFolder, initial.folder])

  // Re-probe installed agent CLIs every time Welcome mounts so a CLI installed
  // while the app runs is picked up without a restart.
  useEffect(() => {
    void useAgentAvailabilityStore.getState().refresh()
    // Same reason for the agents' hooks and MCP entries (SWA-83).
    void useSetupStatusStore.getState().recheck()
    // A default saved with a since-deleted account would select nothing;
    // fall back to the default account once the profiles are known.
    void useAgentAccountsStore.getState().refresh().then(() => {
      const { accounts: known, error } = useAgentAccountsStore.getState()
      if (error === null) setAccountSelections((prev) => withKnownAccounts(prev, new Set(known.map((a) => a.id))))
    })
  }, [])

  function isAvailable(agentId: string): boolean {
    return isTemplateAvailable(templateById(agentId), availability)
  }

  // Picking "Defaults" or a template replaces every composer choice; an
  // empty template folder keeps the folder already chosen.
  const applyTemplate = (id: string): void => {
    setTemplateId(id)
    const picked = id === '' ? defaults : templates.find((t) => t.id === id)
    if (!picked) return
    // Ticked resume sessions already take slots: shrink the template to fit
    // the 12-pane cap rather than letting it breach it.
    const preset = fitPresetToCap(withAvailableAgents(picked, isAvailable), resumePanes.length)
    setTerminalCount(preset.terminalCount)
    setCounts(preset.agentCounts)
    setAccountSelections(withKnownAccounts(preset.accountSelections, new Set(accounts.map((a) => a.id))))
    setIsolateWorktrees(preset.isolateWorktrees)
    setSplitAgent(preset.splitAgent)
    if (preset.folder.trim() !== '') setFolder(preset.folder.trim())
  }

  const currentPreset = (): WorkspacePreset => ({
    folder: trimmedFolder,
    terminalCount,
    agentCounts: liveCounts,
    accountSelections,
    isolateWorktrees,
    splitAgent
  })

  const flashNotice = (text: string): void => {
    setSavedNotice(text)
    window.setTimeout(() => setSavedNotice(''), 2500)
  }

  const saveAsDefault = (): void => {
    useWorkspacePresetsStore.getState().setDefaults(currentPreset())
    flashNotice('Saved as default')
  }

  const existingTemplate = templateName === null ? undefined : findTemplateByName(templates, templateName)

  const saveTemplate = (): void => {
    const name = (templateName ?? '').trim()
    if (name === '') return
    const store = useWorkspacePresetsStore.getState()
    if (existingTemplate) {
      store.updateTemplate(existingTemplate.id, existingTemplate.name, currentPreset())
      setTemplateId(existingTemplate.id)
    } else {
      setTemplateId(store.addTemplate(name, currentPreset()))
    }
    setTemplateName(null)
    flashNotice(`Template “${name}” saved`)
  }

  // Ordered agent ids — drives both the layout preview and createWorkspace.
  // Templates appear in TEMPLATES order, unassigned slots fill with 'terminal'.
  // Agents the probe has found missing never spawn and are never saved: only
  // installed agents have a row, and the next count edit drops hidden counts.
  const liveCounts = withAvailableAgents({ ...initial, agentCounts: counts }, isAvailable).agentCounts
  const codexHint = codexHookHint({
    codexAvailable: availability.codex === true,
    sessionHooks: codexSessionHooks,
    codexCount: liveCounts.codex ?? 0
  })
  const agentIds = allocateAgents(terminalCount, liveCounts)

  const trimmedFolder = folder.trim()
  const canCreate = trimmedFolder !== ''

  // Probe whether the chosen folder is inside a git repo. list returns []
  // for non-repos and for the home-dir guard.
  useEffect(() => { setSubmitError(null) }, [trimmedFolder, isolateWorktrees])

  useEffect(() => {
    if (trimmedFolder === '') {
      setIsGitRepo(false)
      setRepoSubfolder(false)
      return
    }
    let cancelled = false
    setIsGitRepo(false)
    setRepoSubfolder(false)
    const timer = window.setTimeout(() => { void listWorktrees(trimmedFolder)
      .then((trees) => {
        if (cancelled) return
        // A repo with an unborn HEAD (fresh `git init`, zero commits) lists
        // its main worktree with an all-zero head. `git worktree add` cannot
        // check out from an unborn HEAD, so we disable this feature until
        // the repo has at least one commit.
        const main = trees.find((t) => t.isMain)
        const unborn = main !== undefined && /^0+$/.test(main.head)
        setIsGitRepo(trees.length > 0 && !unborn)
        setRepoSubfolder(isRepoSubfolder(trees, trimmedFolder))
      })
      .catch(() => {
        if (!cancelled) {
          setIsGitRepo(false)
          setRepoSubfolder(false)
        }
      }) }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [trimmedFolder])

  // Loading history never blocks starting a new session.
  useEffect(() => {
    setSessions([])
    setTickedSessions(new Set())
    setApproved(false)
    setSessionTargets({})
    setScanState(trimmedFolder ? 'loading' : 'idle')
    // A filter chosen for one project is meaningless for the next — and so
    // is a dialog left open over the next folder's list.
    setSessionFilter('all')
    setSessionsDialogOpen(false)
    if (trimmedFolder === '') return
    let cancelled = false
    // A full CLI history scan is expensive, especially across account profiles.
    // Wait until folder editing settles; obsolete timers never start native work.
    const timer = window.setTimeout(() => { void listAgentSessions(trimmedFolder)
      .then((entries) => {
        if (!cancelled) {
          setSessions(mergeSessions(entries, availability))
          setScanState('idle')
        }
      })
      .catch(() => {
        if (!cancelled) setScanState('error')
      }) }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [trimmedFolder, availability, accounts, scanRevision])

  const browse = async (): Promise<void> => {
    const picked = await pickFolder(trimmedFolder)
    if (picked) setFolder(picked)
  }

  const selected = sessions.filter(e => tickedSessions.has(sessionKey(e)))
  const resumePanes = retargetResumePanes(selected, sessionTargets, sessionKey).map(e => ({
    agentId: e.agentId, sessionId: e.sessionId, cwd: e.cwd, accountId: e.accountId,
    moved: 'fromAccountId' in e && !e.sharedAccounts?.includes(e.accountId ?? null),
    fromAccountId: e.fromAccountId
  }))
  const sharing = selected.flatMap((e, i) => {
    const target = resumePanes[i].accountId
    if ((!e.ownerUnknown && target === e.accountId) || sessionTargets[sessionKey(e)] === undefined) return []
    return [e.title + ' → ' + (target ? accounts.find(a => a.id === target)?.name ?? 'Unavailable' : 'Default')]
  })
  const needsApproval = sharing.length > 0 && !approved
  // Ticks are kept against the FULL sessions list (above) so a selection made
  // under one filter still counts once the user switches tabs.
  const tabCounts = sessionTabCounts(sessions)
  const filteredSessions = filterSessions(sessions, sessionFilter)
  const visibleSessions = visibleSlice(filteredSessions, false, VISIBLE_SESSION_ROWS)

  const toggleSession = (key: string): void => {
    setApproved(false)
    if (tickedSessions.has(key)) setSessionTargets(prev => {
      const next = { ...prev }
      delete next[key]
      return next
    })
    setTickedSessions((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }
  const totalPaneCount = terminalCount + resumePanes.length
  const maxTiles = TERMINAL_COUNTS[TERMINAL_COUNTS.length - 1] // 12
  const canTickMore = totalPaneCount < maxTiles

  const submit = async (): Promise<void> => {
    // isSubmitting guards against a second Create click (or a duplicate
    // Ctrl+Enter) firing while worktree provisioning is still in flight —
    // without it, a slow `git worktree add` could be kicked off twice for
    // the same plan, racing two workspaces into existence.
    if (!canCreate || isSubmitting || needsApproval) return
    setIsSubmitting(true)
    setSubmitError(null)
    try {
      const available = () => {
        const open = openSessions(useAppStore.getState().workspaces)
        const unique = new Set(selected.map(openSessionKey))
        return selected.length === unique.size && selected.every(e => !open.has(openSessionKey(e)))
      }
      if (!available()) {
        setSubmitError('A conversation is already open or selected twice. Choose only one copy.')
        return
      }
      if (selected.some(e => {
        const target = sessionTargets[sessionKey(e)]
        return e.ownerUnknown && (target === undefined || !e.sharedAccounts?.includes(target))
      })) {
        setSubmitError('Choose an account for each selected session with an unknown owner.')
        return
      }
      const verified = async (afterCopy = false) => {
        const checks = await Promise.all(selected.map((e, i) => !e.revision ||
          (afterCopy && resumePanes[i].moved ? verifyResumeTransfer(trimmedFolder, e.agentId, e.sessionId,
            e.accountId, resumePanes[i].accountId, e.revision).catch(() => false) :
          verifyResumeSession(trimmedFolder, e.agentId, e.sessionId,
            resumePanes[i].moved ? e.accountId : resumePanes[i].accountId, e.revision).catch(() => false))))
        if (checks.every(Boolean)) return true
        setSubmitError('Session changed or unavailable. Refresh the session list and choose again.')
        return false
      }
      if (selected.length && !await verified()) return
      // An explicit choice must survive the credential refresh and worktree
      // provisioning. Never silently launch on Default if the choice vanished.
      const chosen = agentIds.flatMap(agent => agent && accountSelections[agent] ? [accountSelections[agent]] : [])
      const poolIds = [...new Set(chosen.flatMap(s => s.mode === 'pool' ? [s.poolId] : []))]
      let bindings: Awaited<ReturnType<typeof bindResumeTransfers>>
      try {
        bindings = await bindResumeTransfers(resumePanes, useAgentAccountsStore.getState)
        resumePanes.forEach((pane, i) => {
          const guard = bindings.get(pane)
          if (guard) bindings.set(pane, { ...guard, revision: selected[i].revision, canCommit: () => available() && guard.canCommit() })
        })
      } catch {
        setSubmitError('A session login changed or could not be verified. Check your account choices.')
        return
      }
      const explicit = bindings.size > 0 || poolIds.length > 0 || chosen.some(s => s.mode === 'fixed' && s.accountId) ||
        resumePanes.some(pane => pane.accountId)
      const snapshot = () => JSON.stringify(poolIds.map(id => useAccountPoolStore.getState().pools.find(p => p.id === id)))
      const original = snapshot()
      const valid = () => {
        if (!available()) {
          setSubmitError('A selected conversation opened in another pane. Review your selection.')
          return false
        }
        if (!explicit) return true
        const current = useAgentAccountsStore.getState()
        if (!current.error && [...bindings.values()].every(g => g.canCommit()) && original === snapshot() && poolIds.every(id => pickPoolStart(id)) &&
          resumePanes.every(p => !p.accountId || current.accounts.some(a => a.id === p.accountId &&
            a.agentId === p.agentId && accounts.some(old => old.id === a.id && old.configDir === a.configDir))) &&
          chosen.every(s => s.mode !== 'fixed' || !s.accountId || current.accounts.some(a =>
            a.id === s.accountId && accounts.some(old => old.id === a.id && old.configDir === a.configDir)))) return true
        setSubmitError('A selected account or pool changed or is unavailable. Check your choices before creating the workspace.')
        return false
      }
      if (explicit) {
        await Promise.all([useAgentAccountsStore.getState().refresh(), poolIds.length ? useAccountPoolStore.getState().refresh() : undefined])
        try {
          await Promise.all(poolIds.map(id => useAccountPoolStore.getState().refreshPoolStatuses(id, true)))
        } catch {
          setSubmitError('Could not verify the selected pool logins. Check Settings > Accounts and try again.')
          return
        }
        if (!valid()) return
      }
      addRecentFolder(trimmedFolder)

      // SWA-94: never for a subfolder of a larger repo — the worktree would be
      // the whole repo and the panes would start at its root, not here.
      const isolate = isolateWorktrees && git !== false && !repoSubfolder
      let paneWorktrees: ({ path: string; branch: string } | null)[] | undefined

      if (isolate) {
        try {
          // Auto-initialize git if folder is not a repo and has no commits
          await ensureRepoWithCommit(trimmedFolder)
        } catch (err) {
          setIsSubmitting(false)
          setSubmitError(`Could not set up git in this folder: ${String(err)}`)
          return
        }

        // Provision isolation BEFORE the workspace exists: leaves are born inside
        // their worktrees, so no pane ever runs on the main checkout by accident
        // (v2 spec — the toggle is a guarantee, not a suggestion to the agent).
        const plan = planWorktreeBranches(agentIds)
        paneWorktrees = await provisionWorktrees(plan, (name) =>
          createWorktree(trimmedFolder, name)
        )
      }

      if (!valid()) return
      // Never silently launch on a different account after a failed transfer.
      const { panes: panesToResume, failed } = await carryResumePanes(resumePanes, transferAgentSession, bindings)
      if (!valid()) return
      if (failed.length > 0) {
        setSubmitError('Could not copy a session to the selected account. Review your choices and try again.')
        return
      }

      if (selected.length && (!await verified(true) || !valid())) return
      createWorkspace({
        cwd: trimmedFolder,
        terminalCount,
        agentIds,
        ...(() => {
          const panes = allocatePanes(agentIds, accounts, accountSelections, poolId => pickPoolStart(poolId))
          return { accountIds: panes.map(p => p.accountId), poolIds: panes.map(p => p.poolId) }
        })(),
        accountSelections: workspaceAccountSelections(accountSelections),
        worktreeMode: isolate,
        paneWorktrees,
        resumePanes: panesToResume.length > 0 ? panesToResume : undefined,
        defaultAgentId: splitAgent === '' ? undefined : splitAgent,
        name: workspaceName
      })
    } finally {
      setIsSubmitting(false)
    }
  }

  // Document-level Ctrl/⌘+Enter shortcut — fires even when nothing in the
  // composer has focus (nothing is focused on first mount). Re-registered
  // whenever inputs change to avoid stale-closure bugs.
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault()
        void submit()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [trimmedFolder, terminalCount, counts, isolateWorktrees, isGitRepo, repoSubfolder, isSubmitting, tickedSessions, sessions, sessionTargets, needsApproval, accounts, accountSelections]) // eslint-disable-line react-hooks/exhaustive-deps

  // Build caption: "4 panes · 2×2 · 2 AI agents · 2 Terminals"
  const aiCount = agentIds.filter((id) => id !== DEFAULT_TEMPLATE_ID).length
  const termCount = agentIds.length - aiCount
  const aiClause =
    aiCount > 0 ? ` · ${aiCount} ${aiCount === 1 ? 'AI agent' : 'AI agents'}` : ''
  const termClause = ` · ${termCount} ${termCount === 1 ? 'Terminal' : 'Terminals'}`
  const resumedClause = resumePanes.length > 0 ? ` · ${resumePanes.length} resumed` : ''
  const caption = `${layoutSummary(totalPaneCount)}${aiClause}${termClause}${resumedClause}`

  const visibleRecents = visibleSlice(recents, false, VISIBLE_RECENT_ROWS)

  return (
    <div className="mx-auto flex min-h-full max-w-5xl flex-col justify-center px-10 py-6">
      <header className="mb-4">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Swarmterm</h1>
        <p className="mt-1 text-base text-muted-foreground">Run many terminals, side by side.</p>
      </header>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(320px,420px)]">
        {/* LEFT: COMPOSE — working folder + recent folders */}
        <section className="flex min-h-0 min-w-0 flex-col rounded-xl border border-border bg-card p-4">
          <h2 className="mb-4 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Compose
          </h2>

          {/* Working folder */}
          <div>
            <label className="mb-1.5 block text-sm font-medium text-foreground">
              Working folder
            </label>
            <div className="flex items-center gap-2 rounded-lg border border-input bg-background px-3 py-2 focus-within:ring-1 focus-within:ring-ring">
              <Folder className="h-4 w-4 shrink-0 text-muted-foreground" />
              <input
                value={folder}
                onChange={(e) => setFolder(e.target.value)}
                placeholder="Choose a folder…"
                spellCheck={false}
                className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
              />
              <Button variant="ghost" size="sm" onClick={() => void browse()}>
                <FolderSearch className="h-4 w-4" />
                Browse
              </Button>
            </div>
            {isBroadFolder(folder, homeDir) && (
              <p className="mt-1.5 text-xs text-amber-500" data-testid="broad-folder-warning">
                This is your whole user folder or a drive. Pick a project folder: Swarmterm watches every file
                below it, and agents will ask you to trust all of it.
              </p>
            )}
          </div>

          {/* Workspace name — optional; the placeholder shows the default. */}
          <div className="mt-3">
            <label htmlFor="welcome-workspace-name" className="mb-1.5 block text-sm font-medium text-foreground">
              Name <span className="font-normal text-muted-foreground">(optional)</span>
            </label>
            <input
              id="welcome-workspace-name"
              value={workspaceName}
              onChange={(e) => setWorkspaceName(e.target.value)}
              placeholder={folder.trim() === '' ? 'Named after the folder' : folderName(folder.trim())}
              maxLength={60}
              spellCheck={false}
              className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none placeholder:text-muted-foreground focus:ring-1 focus:ring-ring"
            />
          </div>

          {savedWorkspaces.length > 0 && <section aria-label="Saved workspaces" className="mt-5">
            <h3 className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Saved workspaces</h3>
            <div className="max-h-80 space-y-2 overflow-y-auto">{savedWorkspaces.map(workspace => <SavedWorkspaceCard key={workspace.id} workspace={workspace} />)}</div>
          </section>}
          {codexHint !== null && <p className="mt-3 text-xs text-muted-foreground">{codexHint}</p>}

          {/* Recent folders — inline list capped at VISIBLE_RECENT_ROWS;
              "Show all" opens the searchable pick-one dialog over the full
              list (the title-bar search dropdown stays for quick picks). */}
          {visibleRecents.length > 0 && (
            <div className="mt-5">
              <p className="mb-2 shrink-0 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Recent
              </p>
              <div className="space-y-0.5">
                {visibleRecents.map((path) => (
                  <div
                    key={path}
                    role="button"
                    tabIndex={0}
                    onClick={() => setFolder(path)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        setFolder(path)
                      }
                    }}
                    className="group flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent"
                  >
                    <span
                      title={folderName(path)}
                      className="min-w-0 max-w-[50%] shrink-0 truncate text-sm font-medium text-foreground"
                    >
                      {folderName(path)}
                    </span>
                    <span
                      title={path}
                      className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
                    >
                      {path}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation()
                        removeRecentFolder(path)
                      }}
                      aria-label={`Remove ${folderName(path)} from recents`}
                      className="shrink-0 rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:bg-background hover:text-foreground group-hover:opacity-100"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
              {hiddenCount(recents.length, false, VISIBLE_RECENT_ROWS) > 0 && (
                <button
                  type="button"
                  onClick={() => setRecentsDialogOpen(true)}
                  className="mx-auto mt-1 block text-xs text-muted-foreground hover:text-foreground"
                >
                  Show all ({recents.length})
                </button>
              )}
            </div>
          )}

          {/* Resume sessions — recorded by the agent CLIs themselves for this
              folder; ticking one appends a pane that re-enters that session.
              Sits last (after Recent) since it's per-folder and often empty;
              tabs filter the list by agent, ticks always count against the
              full unfiltered list. */}
          {trimmedFolder && (
            <div className="mt-5">
              <div className="mb-2 flex items-center justify-between">
                <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  Resume sessions
                </p>
                <button type="button" className="text-xs text-muted-foreground hover:text-foreground"
                  disabled={scanState === 'loading' || isSubmitting} onClick={() => refreshSessions(n => n + 1)}>
                  Refresh sessions
                </button>
                {tickedSessions.size > 0 && (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {tickedSessions.size} selected
                  </span>
                )}
              </div>
              {scanState === 'loading' ? <p role="status" className="text-xs">Looking for sessions…</p>
                : scanState === 'error' ? <p role="alert" className="text-xs">Could not load sessions. Try refreshing.</p>
                : !sessions.length && <p className="text-xs text-muted-foreground">No sessions found for this folder.</p>}
              <div className="mb-2 flex flex-wrap gap-1">
                {SESSION_FILTER_TABS.map((tab) => {
                  const count = tabCounts[tab] ?? 0
                  const active = sessionFilter === tab
                  const empty = tab !== 'all' && count === 0
                  return (
                    <button
                      key={tab}
                      type="button"
                      aria-pressed={active}
                      disabled={empty}
                      onClick={() => setSessionFilter(tab)}
                      className={cn(
                        'flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs',
                        // Matches the terminal-count tile buttons' selected/idle
                        // treatment (ring+accent, not the brief's default primary)
                        // so the two pill families read as one control language.
                        active
                          ? 'border-ring bg-accent text-foreground ring-1 ring-ring'
                          : 'border-border text-muted-foreground hover:bg-accent hover:text-foreground',
                        empty && 'cursor-not-allowed opacity-40 hover:bg-transparent hover:text-muted-foreground'
                      )}
                    >
                      {tab !== 'all' && (
                        <AgentIcon template={templateById(tab)} className="h-3 w-3 shrink-0" />
                      )}
                      {tab === 'all' ? 'All' : templateById(tab).name} ({count})
                    </button>
                  )
                })}
              </div>
              <div className="space-y-0.5">
                {visibleSessions.map((s) => {
                  const key = sessionKey(s)
                  const ticked = tickedSessions.has(key)
                  return (
                    <SessionRow
                      key={key}
                      session={s}
                      terminalId={matchingTerminal(s, openPanes)}
                      conflict={openPanes.has(openSessionKey(s))}
                      ticked={ticked}
                      disabled={!ticked && !canTickMore}
                      onToggle={() => toggleSession(key)}
                      target={sessionTargets[key]}
                      onTargetChange={(accountId) => setSessionTarget(key, accountId)}
                    />
                  )
                })}
              </div>
              {sessions.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSessionsDialogOpen(true)}
                  className="mx-auto mt-1 block text-xs text-muted-foreground hover:text-foreground"
                >
                  Search all sessions ({sessions.length}) · Filter by account
                </button>
              )}
            </div>
          )}
        </section>

        {/* RIGHT: TERMINALS — tile count selector + AI agent steppers + live preview + create */}
        <section className="flex min-h-0 min-w-0 flex-col rounded-xl border border-border bg-card p-4">
          <h2 className="mb-4 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Terminals
          </h2>

          {/* Template / defaults picker */}
          {templates.length > 0 && (
            <label className="mb-4 flex items-center justify-between gap-3">
              <span className="text-sm font-medium text-foreground">Template</span>
              <select
                aria-label="Workspace template"
                value={templateId}
                onChange={(e) => applyTemplate(e.target.value)}
                className="h-8 min-w-0 max-w-[60%] rounded-md border border-pane-border bg-card px-2 text-sm text-foreground"
              >
                <option value="">Defaults</option>
                {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </label>
          )}

          <AgentCountEditor
            terminalCount={terminalCount}
            setTerminalCount={setTerminalCount}
            counts={counts}
            setCounts={setCounts}
            accountSelections={accountSelections}
            setAccountSelections={setAccountSelections}
            extraPanes={resumePanes.length}
          />

          {/* Live preview — fixed, bounded height so the panel stays compact and
              the whole Welcome fits the window without scrolling; the grid scales
              down within this box at high pane counts. */}
          <div className="mb-3">
            <p className="mb-1.5 text-xs text-muted-foreground">Preview</p>
            <div className="h-[120px]">
              <LayoutPreview
                terminalCount={totalPaneCount}
                agents={[...agentIds, ...resumePanes.map((p) => p.agentId)]}
              />
            </div>
          </div>

          {/* Caption */}
          <p className="mb-4 text-center text-xs tabular-nums text-muted-foreground">{caption}</p>

          {/* Worktree isolation — enables the MCP worktree tools per workspace */}
          <label
            className={cn(
              'mb-3 flex cursor-pointer items-start gap-2',
              worktreeNote !== null && 'opacity-50',
              (git === false || repoSubfolder) && 'cursor-not-allowed'
            )}
            title={worktreeNote ?? undefined}
          >
            <input
              type="checkbox"
              disabled={git === false || repoSubfolder}
              checked={isolateWorktrees && git !== false && !repoSubfolder}
              onChange={(e) => setIsolateWorktrees(e.target.checked)}
              className="mt-0.5 accent-current"
            />
            <span>
              <span className="block text-sm font-medium text-foreground">
                Isolate features in git worktrees
              </span>
              <span className="block text-xs text-muted-foreground">
                {git === false || repoSubfolder ? worktreeNote : 'Each agent pane starts in its own worktree and branch.'}
              </span>
            </span>
          </label>

          {/* Per-workspace default for the pane header's Split buttons */}
          <label className="mb-3 flex items-center justify-between gap-3">
            <span>
              <span className="block text-sm font-medium text-foreground">Split opens</span>
              <span className="block text-xs text-muted-foreground">
                What a new split pane starts with in this workspace.
              </span>
            </span>
            <select
              value={splitAgent}
              onChange={(e) => setSplitAgent(e.target.value)}
              className="h-8 rounded-md border border-pane-border bg-card px-2 text-sm text-foreground"
            >
              <option value="">Settings default ({templateById(globalSplitAgent).name})</option>
              {TEMPLATES.filter((t) => isTemplateAvailable(t, availability) || t.id === splitAgent).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                  {isTemplateAvailable(t, availability) ? '' : ' (not installed)'}
                </option>
              ))}
            </select>
          </label>

          {/* Save the composer's choices for next time */}
          <div className="mb-3 flex flex-wrap items-center gap-1.5">
            <Button variant="outline" size="sm" onClick={saveAsDefault} title="Start every new workspace with these choices">
              Save as default
            </Button>
            <Button variant="outline" size="sm" onClick={() => setTemplateName(templateName === null ? '' : null)}>
              Save as template…
            </Button>
            {savedNotice !== '' && <span role="status" className="text-xs text-muted-foreground">{savedNotice}</span>}
          </div>
          {templateName !== null && (
            <form
              className="mb-3 flex items-center gap-1.5"
              onSubmit={(e) => { e.preventDefault(); saveTemplate() }}
            >
              <input
                autoFocus
                value={templateName}
                onChange={(e) => setTemplateName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setTemplateName(null) } }}
                placeholder="Template name"
                aria-label="Template name"
                spellCheck={false}
                className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-sm outline-none focus:ring-1 focus:ring-ring"
              />
              <Button type="submit" size="sm" disabled={templateName.trim() === ''}>
                {existingTemplate ? 'Overwrite' : 'Save'}
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setTemplateName(null)}>
                Cancel
              </Button>
            </form>
          )}

          {sharing.length > 0 && (
            <label className="flex items-start gap-2 break-words text-sm">
              <input type="checkbox" checked={approved} onChange={e => setApproved(e.target.checked)} />
              <span>I agree to share conversation history with the selected accounts.
                {sharing.map((line, i) => <span key={i} className="block">{line}</span>)}
              </span>
            </label>
          )}
          {/* Create workspace button */}
          <div className="mt-auto">
            <Button
              className="w-full"
              onClick={() => void submit()}
              disabled={!canCreate || isSubmitting || needsApproval}
            >
              {isSubmitting ? 'Creating worktrees…' : 'Create workspace'}
            </Button>
            {submitError !== null && (
              <p role="alert" data-welcome-error className="mt-2 break-words text-center text-xs text-destructive">{submitError}</p>
            )}
            <p className="mt-2 text-center text-xs text-muted-foreground">
              {canCreate ? 'Press ⌘↵ / Ctrl+↵ to create' : 'Choose a working folder to continue'}
            </p>
          </div>
        </section>
      </div>

      <SessionsDialog
        open={sessionsDialogOpen}
        onClose={() => setSessionsDialogOpen(false)}
        sessions={sessions}
        openPanes={openPanes}
        tickedKeys={tickedSessions}
        onToggle={toggleSession}
        targets={sessionTargets}
        onTargetChange={setSessionTarget}
        canTickMore={canTickMore}
        slotsLeft={maxTiles - totalPaneCount}
      />

      <RecentsDialog
        open={recentsDialogOpen}
        onClose={() => setRecentsDialogOpen(false)}
        onPick={setFolder}
      />
    </div>
  )
}
