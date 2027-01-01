import { deploymentPlan, deploymentRequest, readDeploymentTabs, rememberOpen, verifyDeployment } from '@/lib/deployment-workspaces'
import { TakeoverError } from '@/remote/boot-failure'
import { flushBoot, syncBoot } from '@/remote/boot-snapshot'
import { create } from 'zustand'
import {
  captureSession, desktopStartup, moveAutoOpen, pinIfNew, readPinNew, readSaved, readSession,
  setAutoOpen, storePinNew, storeSaved, storeSession, toSaved, upsertSaved,
  type SavedLeaf, type SavedWorkspace, type WorkspaceSession,
} from '@/lib/saved-workspaces'
import { startSavedWorkspaceSync } from '@/lib/saved-workspace-sync'
import { prepareSavedWorkspace, savedLeaves, type SavedWorkspaceInspection } from '@/lib/saved-workspace-restore'
import { inspectSavedWorkspace } from '@/tauri/sessions'
import { getDetachedPanes, getTerminalHostSettings, keepDetachedPanes, releaseDetachedPanes, type DetachedPane } from '@/tauri/terminal-host'
import { reattachResolver, savedPaneIds } from '@/lib/host-reattach'
import { adoptFreshPanes } from '@/lib/boot-adoption'
import { useBootPanes } from '@/lib/boot-panes'
import { collectLeaves } from '@/lib/layout-tree'
import { useAppStore } from './app-store'
import { useTerminalPrefStore } from './terminal-pref-store'
import { useAgentAvailabilityStore } from './agent-availability-store'
import { useShellAvailabilityStore } from './shell-availability-store'

interface SavedState {
  entries: SavedWorkspace[]
  opening: string[]
  error: string | null
  notice: string | null
  writable: boolean
  /** True while the startup workspaces open — keeps Welcome from flashing. */
  autostarting: boolean
  /** Last committed open workspaces, or null when previous-session restore is off. */
  session: WorkspaceSession | null
  setRestorePreviousSession: (on: boolean) => void
  /** Settings → Workspaces: every newly created workspace is pinned to open on startup. */
  pinNew: boolean
  setPinNew: (on: boolean) => void
  hydrate: () => void
  save: (entries: SavedWorkspace[]) => void
  open: (id: string, canRestore?: () => boolean) => Promise<void>
  rename: (id: string, name: string) => void
  forget: (id: string) => void
  setAutoOpen: (id: string, on: boolean) => void
  moveAutoOpen: (id: string, delta: -1 | 1) => void
  openAutostart: (list?: SavedWorkspace[], active?: string) => Promise<void>
  dismissNotice: () => void
}

function exportBoot(entries: SavedWorkspace[]) {
  syncBoot(entries, () => useSavedWorkspacesStore.setState({
    notice: 'Remote startup could not be saved. Check pairing and pinned sessions before rebooting.',
  }))
}

type RequiredPanes = Map<string, { workspaceId: string; sessionId?: string; pane: DetachedPane }>
// Not the session id: /clear and /resume change it in a running pane, and the
// host keeps the one the pane was started with. The pane itself is already
// identified by its terminal id and natively verified generation.
function sameOwner(pane: DetachedPane, saved: SavedLeaf) {
  const meta = pane.meta
  return pane.terminalId === saved.terminalId && pane.cwd === saved.cwd &&
    meta?.agentId === saved.agentId && meta.accountId === (saved.accountId ?? null)
}

/** A pane that still runs needs no session file to be resumed from. After
 * /clear there is none until the first message. */
function keepRunningSessions(saved: SavedWorkspace, inspection: SavedWorkspaceInspection,
  required: RequiredPanes): SavedWorkspaceInspection {
  const leaves = savedLeaves(saved.layout)
  return { ...inspection, panes: inspection.panes.map((pane, i) =>
    required.has(leaves[i]?.terminalId ?? '') ? { ...pane, sessionAvailable: true } : pane) }
}

// Inspection can legitimately clear a missing account or session for a fresh
// launch. Never attach a running CLI to that fallback workspace.
export function verifyPreparedOwners(saved: SavedWorkspace, required: RequiredPanes) {
  const owners = savedLeaves(saved.layout)
  for (const [id, { workspaceId, sessionId, pane }] of required) {
    const matches = owners.filter(p => p.terminalId === id)
    if (workspaceId !== saved.id && !matches.length) continue
    if (workspaceId !== saved.id || matches.length !== 1 || !sameOwner(pane, matches[0]) ||
        matches[0].sessionId !== sessionId) {
      throw new Error('The saved session no longer matches the original startup pane.')
    }
  }
}

function readDesktop() {
  const session = readSession(window.localStorage)
  // Hydration precedes the upgrade request. Protect the deployment's layouts
  // from eviction without selecting any of them for ordinary startup.
  let deploymentIds: string[] | undefined
  try { deploymentIds = readDeploymentTabs(window.localStorage)?.ids }
  catch { /* Only a deployment must fail on an unreadable upgrade list. */ }
  return { entries: readSaved(window.localStorage, session, deploymentIds), session }
}

// The host has confirmed these generations natively, but the renderer
// still needs its own successful discovery before it can restore a pane.
// Prime the ordinary cache once. Never downgrade an IPC failure to [] here.
let handoff: ReturnType<typeof readDesktop> & { required: RequiredPanes } | undefined
export async function prepareWorkspaceHandoff(expected: [string, string][]) {
  const list = await getDetachedPanes().catch(() => { throw new TakeoverError('list') })
  const running = list.filter(p => expected.some(([id, spawn]) => p.terminalId === id && p.spawnId === spawn))
  let stored: ReturnType<typeof readDesktop>
  try { stored = readDesktop() } catch { throw new TakeoverError('storage') }
  const entries = adoptFreshPanes(stored.entries, running, Date.now())
  // The worker still starts only pins. If a previously pinned pane is now
  // reopening on the desktop, verify its generation before attaching it too.
  const boot = desktopStartup(entries, stored.session).flatMap(w => savedLeaves(w.layout).map(leaf => ({ workspaceId: w.id, leaf })))
  const saved = savedPaneIds(entries)
  const required: RequiredPanes = new Map()
  for (const [id, spawn] of expected) {
    // Taken over once, then its workspace no longer opens on start. It keeps
    // running for that workspace like any other pane and blocks nothing.
    if (!boot.some(p => p.leaf.terminalId === id) && saved.includes(id)) continue
    const matches = list.filter(p => p.terminalId === id)
    const owner = boot.find(p => p.leaf.terminalId === id)
    if (!matches.length) throw new TakeoverError('missing')
    if (required.has(id) || matches.length !== 1 || matches[0].spawnId !== spawn) throw new TakeoverError('generation')
    if (!owner || saved.filter(key => key === id).length !== 1) throw new TakeoverError('workspace')
    if (!sameOwner(matches[0], owner.leaf)) throw new TakeoverError('owner')
    required.set(id, { workspaceId: owner.workspaceId, sessionId: owner.leaf.sessionId, pane: matches[0] })
  }
  detached = Promise.resolve(list)
  hostPaneIds = true
  const transfer = handoff = { entries, session: stored.session, required }
  return {
    /** The panes that have to be attached before the desktop is accepted. */
    expected: expected.filter(([id]) => required.has(id)),
    commit: () => {
      if (handoff !== transfer) return
      handoff = undefined
      useBootPanes.setState({ spawns: new Map(expected) })
      const saved = useSavedWorkspacesStore.getState()
      if (saved.writable) { persist(saved.entries); rememberTabs() }
      if (sync) recordSession()
    },
  }
}

function persist(entries: SavedWorkspace[]): void {
  // A provisional restore may still fail. Even pagehide, shutdown and
  // debounced writes must leave the last committed terminal IDs intact.
  if (handoff) return
  try { storeSaved(window.localStorage, entries); exportBoot(entries); useSavedWorkspacesStore.setState({ error: null }) }
  catch { useSavedWorkspacesStore.setState({ error: 'Saved workspaces could not be written. Check available storage.' }) }
}

// Keep the full previous set while startup inspections or a provisional
// handoff are in flight, even if a quit or pagehide flushes the layouts.
function recordSession(enabled?: boolean): void {
  const saved = useSavedWorkspacesStore.getState()
  if (!saved.writable || handoff || (enabled === undefined && (!tracking || saved.autostarting || !saved.session))) return
  const { workspaces, activeWorkspaceId } = useAppStore.getState()
  const session = enabled === false ? null : captureSession(workspaces, activeWorkspaceId)
  const last = saved.session
  if (last && session && last.activeId === session.activeId && last.open.length === session.open.length &&
      last.open.every((w, i) => w.id === session.open[i].id && w.focus === session.open[i].focus)) return
  try {
    storeSession(window.localStorage, session)
    useSavedWorkspacesStore.setState({ session })
  } catch {
    useSavedWorkspacesStore.setState({ notice: 'The startup session could not be saved. Check available storage.' })
  }
}
// Panes that survived the last app instance in the terminal host (SWA-56),
// asked once per process; every open takes from it. Fail-open: no host, no
// reattach, workspaces open as before.
let detached: Promise<DetachedPane[]> | undefined
function detachedPanes(): Promise<DetachedPane[]> {
  detached ??= getDetachedPanes().catch(() => [])
  return detached
}
function takeDetached(ids: string[]): void {
  if (!detached || !ids.length) return
  const gone = new Set(ids)
  detached = detached.then(list => list.filter(p => !gone.has(p.terminalId)))
}
// Read synchronously so the very first frame already knows Welcome stays hidden.
function startupPending(): boolean {
  try {
    if (typeof window === 'undefined') return false
    const { entries, session } = readDesktop()
    return desktopStartup(entries, session).length > 0
  } catch { return false }
}
function initialPinNew(): boolean {
  try { return typeof window !== 'undefined' && readPinNew(window.localStorage) } catch { return false }
}
// Ids stored or snapshotted in this process: only an id never seen is a new workspace.
const seenIds = new Set<string>()
/** Test hook: forget which workspace ids this process has seen. */
export function resetSeenWorkspaceIds(): void { seenIds.clear() }
export const useSavedWorkspacesStore = create<SavedState>((set, get) => ({
  entries: [], opening: [], error: null, notice: null, writable: true, autostarting: startupPending(),
  session: { open: [] },
  setRestorePreviousSession: recordSession,
  pinNew: initialPinNew(),
  setPinNew: (on) => {
    set({ pinNew: on })
    try { storePinNew(window.localStorage, on) } catch { set({ notice: 'The startup default could not be saved and will reset on restart.' }) }
  },
  hydrate: () => {
    try {
      const { entries, session } = handoff ?? readDesktop()
      entries.forEach(w => seenIds.add(w.id))
      set({ entries, session, writable: true, error: null })
    }
    catch (e) { set({ writable: false, autostarting: false, error: e instanceof Error ? e.message : 'Saved workspaces could not be read.' }) }
  },
  save: (entries) => {
    if (!get().writable) return
    const pin = get().pinNew
    const open = new Set(useAppStore.getState().workspaces.flatMap(w => w.savedId ? [w.savedId] : []))
    // Saving an early workspace must not evict one still waiting its turn.
    if (get().autostarting) for (const w of get().entries) open.add(w.id)
    const next = entries.reduce((list, entry) => {
      const pinned = pin ? pinIfNew(list, entry, seenIds) : entry
      seenIds.add(entry.id)
      return upsertSaved(list, pinned, open)
    }, get().entries)
    set({ entries: next }); persist(next)
  },
  open: async (id, canRestore) => {
    const existing = useAppStore.getState().workspaces.find(w => w.savedId === id)
    if (existing) { useAppStore.getState().setActiveWorkspace(existing.id); return }
    const saved = get().entries.find(w => w.id === id)
    if (!saved || get().opening.includes(id)) return
    set({ opening: [...get().opening, id], notice: null })
    try {
      const inspection = await inspectSavedWorkspace(saved.cwd, savedLeaves(saved.layout))
      await Promise.all([useAgentAvailabilityStore.getState().refresh(), useShellAvailabilityStore.getState().refresh()])
      // A user can forget/rename a card while inspection is in flight.
      const latest = get().entries.find(w => w.id === id)
      if (!latest) return
      const checked = handoff ? keepRunningSessions(latest, inspection, handoff.required) : inspection
      const result = prepareSavedWorkspace(latest, checked, useAgentAvailabilityStore.getState().availability, useShellAvailabilityStore.getState().availability)
      if (handoff) verifyPreparedOwners(result.saved, handoff.required)
      const taken = useAppStore.getState().workspaces.flatMap(w => collectLeaves(w.layout).map(l => l.terminalId))
      const reattach = reattachResolver(await detachedPanes(), taken)
      // Inspection can outlive a remote connection or race another session resume.
      if (canRestore && !canRestore()) return
      const claimed: string[] = []
      let lostPool = false
      useAppStore.getState().restoreWorkspace(result.saved, leaf => {
        const live = reattach(leaf)
        if (!live && leaf.terminalId && handoff?.required.has(leaf.terminalId)) {
          throw new Error('The original startup pane is unavailable.')
        }
        if (live) claimed.push(live.terminalId)
        // The native takeover verified the exact generation and snapshot
        // above. /clear and /resume can supersede the host's startup id.
        if (live && handoff?.required.has(live.terminalId)) {
          return { ...live, sessionId: leaf.sessionId, verifiedSession: true }
        }
        if (live && leaf.poolId && (live.agentId !== leaf.agentId || live.cwd !== leaf.cwd ||
            live.accountId === undefined || (live.accountId ?? undefined) !== leaf.accountId)) lostPool = true
        return live
      })
      takeDetached(claimed)
      if (claimed.length && !handoff) {
        // Persist the host's actual owner, never the older saved binding.
        const ws = useAppStore.getState().workspaces.find(w => w.savedId === id)
        const snapshot = ws && toSaved(ws, useTerminalPrefStore.getState().shellId, Date.now(), true)
        if (snapshot) result.saved.layout = snapshot.layout
      }
      if (lostPool) result.warnings.push(
        'A running session has another account or folder than its saved pane. Automatic switching is off. To rejoin, choose a pool in the pane’s account menu.'
      )
      // At startup the live sync batches these layouts, including their
      // newly assigned terminal ids. Avoid exporting the whole list per pane.
      if (!get().autostarting || !sync) get().save([{ ...result.saved, updatedAt: Date.now() }])
      if (result.warnings.length) set({ notice: result.warnings.join(' ') })
    } catch (e) { set({ notice: e instanceof Error ? e.message : 'Could not open this workspace. Please try again.' }) }
    finally { set({ opening: get().opening.filter(value => value !== id) }) }
  },
  rename: (id, name) => {
    const saved = get().entries.find(w => w.id === id), trimmed = name.trim()
    if (!saved || !trimmed) return
    get().save([{ ...saved, name: trimmed, updatedAt: Date.now() }])
    const open = useAppStore.getState().workspaces.find(w => w.savedId === id)
    if (open) useAppStore.getState().renameWorkspace(open.id, trimmed)
  },
  forget: (id) => {
    // Its panes still running in the host can never be shown again.
    const forgotten = get().entries.find(w => w.id === id)
    const open = useAppStore.getState().workspaces.some(w => w.savedId === id)
    if (forgotten && !open) void releaseDetachedPanes(savedPaneIds([forgotten])).catch(() => undefined)
    useAppStore.getState().forgetWorkspace(id)
    const entries = get().entries.filter(w => w.id !== id)
    set({ entries }); if (get().writable) persist(entries)
  },
  setAutoOpen: (id, on) => {
    if (!get().writable) return
    const entries = setAutoOpen(get().entries, id, on)
    set({ entries }); persist(entries)
  },
  moveAutoOpen: (id, delta) => {
    if (!get().writable) return
    const entries = moveAutoOpen(get().entries, id, delta)
    set({ entries }); persist(entries)
  },
  openAutostart: async (deployment, active) => {
    const { entries, session } = get()
    // A verified deployment has its own tab order, even when normal restore is off.
    const list = deployment ?? desktopStartup(entries, session)
    if (!list.length) { set({ autostarting: false }); return }
    set({ autostarting: true })
    try {
      // One after another: the navbar order then matches the startup order, and
      // each `open` keeps its own inspection + fallback warnings.
      // `open` resets the notice on entry, so collect each one or a later
      // success would hide why an earlier workspace did not open.
      const notices: string[] = []
      const focus = new Map(session?.open.map(w => [w.id, w.focus]))
      for (const saved of list) {
        await get().open(saved.id)
        const app = useAppStore.getState()
        const ws = app.workspaces.find(w => w.savedId === saved.id && w.id === app.activeWorkspaceId)
        const index = focus.get(saved.id)
        if (ws && index) {
          const pane = collectLeaves(ws.layout)[index]
          if (pane) app.setFocusedLeaf(pane.id)
        }
        const notice = get().notice
        if (notice) notices.push(`${saved.name}: ${notice}`)
      }
      if (notices.length) set({ notice: notices.join(' ') })
      const app = useAppStore.getState()
      const opened = new Map(app.workspaces.map(w => [w.savedId, w.id]))
      const selected = active ?? session?.activeId
      const activeId = (selected && opened.get(selected)) || list.map(w => opened.get(w.id)).find(Boolean)
      if (activeId) app.setActiveWorkspace(activeId)
    } finally {
      set({ autostarting: false })
      if (sync) sync.flush()
      else recordSession()
    }
  },
  dismissNotice: () => set({ notice: null })
}))

// Once per process: HMR or a re-wire must not reopen workspaces the user closed.
let autostartDone = false
let sync: ReturnType<typeof startSavedWorkspaceSync> | undefined
// Snapshots keep pane ids (the reattach key) only while the terminal host is on.
let hostPaneIds = false
export function flushSavedWorkspaces(): Promise<void> { sync?.flush(); return flushBoot() }
/** Settings → Terminal switched the host: re-save with or without pane ids. */
export function setSavedPaneIds(on: boolean): void {
  if (handoff || hostPaneIds === on) return
  hostPaneIds = on
  sync?.refresh()
}
/** Pin an open workspace; flush first, since a fresh one may not be saved yet (debounced sync). */
export function setOpenWorkspaceAutoOpen(savedId: string, on: boolean): void {
  sync?.flush()
  useSavedWorkspacesStore.getState().setAutoOpen(savedId, on)
}
let tracking = false
function rememberTabs() {
  if (!tracking || handoff || !useSavedWorkspacesStore.getState().writable) return
  const { workspaces, activeWorkspaceId } = useAppStore.getState()
  try { rememberOpen(window.localStorage, workspaces, activeWorkspaceId) }
  catch { useSavedWorkspacesStore.setState({ error: 'Could not save open tabs for deployment.' }) }
}

async function restoreStartup(entries: SavedWorkspace[]) {
  const store = useSavedWorkspacesStore.getState()
  useSavedWorkspacesStore.setState({ autostarting: true })
  try {
    const nonce = await deploymentRequest().catch(() => null)
    if (!nonce) {
      await store.openAutostart()
    } else {
      const detached = await detachedPanes()
      if (detached.length) hostPaneIds = true
      const plan = deploymentPlan(window.localStorage, entries, detached)
      await store.openAutostart(plan.list, plan.active)
      const { getTerminalSpawnId } = await import('@/lib/terminal-registry')
      await verifyDeployment(nonce, plan, () => new Map(useAppStore.getState().workspaces.flatMap(w =>
        w.savedId ? [[w.savedId, new Set(collectLeaves(w.layout).map(l => l.terminalId))] as const] : []
      )), getTerminalSpawnId)
    }
    tracking = true
    rememberTabs()
    recordSession()
  } catch (e) {
    useSavedWorkspacesStore.setState({ autostarting: false, error: e instanceof Error ? e.message : 'Workspace restore failed.' })
  }
}

export function wireSavedWorkspaces(): () => void {
  sync?.dispose()
  useSavedWorkspacesStore.getState().hydrate()
  const { writable, entries } = useSavedWorkspacesStore.getState()
  if (writable) exportBoot(entries)
  if (writable && !autostartDone) {
    autostartDone = true
    // Tell the host which surviving panes can still be opened; it closes the
    // rest (or all of them after its deadline if this never arrives).
    const ids = savedPaneIds(useSavedWorkspacesStore.getState().entries)
    void detachedPanes().then(list => { if (list.length) return keepDetachedPanes(ids) }).catch(() => undefined)
    void restoreStartup(entries)
  }
  const current = startSavedWorkspaceSync({
    app: useAppStore, shell: () => useTerminalPrefStore.getState().shellId, paneIds: () => hostPaneIds,
    save: entries => useSavedWorkspacesStore.getState().save(entries), recordSession,
  })
  sync = current
  void getTerminalHostSettings().then(s => setSavedPaneIds(s.enabled)).catch(() => undefined)
  const untabs = useAppStore.subscribe((next, prev) => {
    if (next.activeWorkspaceId !== prev.activeWorkspaceId || next.workspaces.length !== prev.workspaces.length ||
        next.workspaces.some((w, i) => w.savedId !== prev.workspaces[i]?.savedId)) rememberTabs()
  })
  const unpref = useTerminalPrefStore.subscribe((next, prev) => { if (next.shellId !== prev.shellId) current.refresh() })
  window.addEventListener('pagehide', current.flush)
  return () => { untabs(); unpref(); window.removeEventListener('pagehide', current.flush); current.dispose(); if (sync === current) sync = undefined }
}
