import { flushBoot, syncBoot } from '@/remote/boot-snapshot'
import { create } from 'zustand'
import { autoOpenList, moveAutoOpen, pinIfNew, readPinNew, readSaved, setAutoOpen, storePinNew, storeSaved, upsertSaved, type SavedWorkspace } from '@/lib/saved-workspaces'
import { startSavedWorkspaceSync } from '@/lib/saved-workspace-sync'
import { prepareSavedWorkspace, savedLeaves } from '@/lib/saved-workspace-restore'
import { inspectSavedWorkspace } from '@/tauri/sessions'
import { getDetachedPanes, getTerminalHostSettings, keepDetachedPanes, releaseDetachedPanes, type DetachedPane } from '@/tauri/terminal-host'
import { reattachResolver, savedPaneIds } from '@/lib/host-reattach'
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
  openAutostart: () => Promise<void>
  dismissNotice: () => void
}

function exportBoot(entries: SavedWorkspace[]) {
  syncBoot(entries, () => useSavedWorkspacesStore.setState({
    notice: 'Remote startup could not be saved. Check pairing and pinned sessions before rebooting.',
  }))
}

function persist(entries: SavedWorkspace[]): void {
  try { storeSaved(window.localStorage, entries); exportBoot(entries); useSavedWorkspacesStore.setState({ error: null }) }
  catch { useSavedWorkspacesStore.setState({ error: 'Saved workspaces could not be written. Check available storage.' }) }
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
  try { return typeof window !== 'undefined' && autoOpenList(readSaved(window.localStorage)).length > 0 } catch { return false }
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
  pinNew: initialPinNew(),
  setPinNew: (on) => {
    set({ pinNew: on })
    try { storePinNew(window.localStorage, on) } catch { set({ notice: 'The startup default could not be saved and will reset on restart.' }) }
  },
  hydrate: () => {
    try { const entries = readSaved(window.localStorage, true); entries.forEach(w => seenIds.add(w.id)); set({ entries, writable: true, error: null }) }
    catch (e) { set({ writable: false, autostarting: false, error: e instanceof Error ? e.message : 'Saved workspaces could not be read.' }) }
  },
  save: (entries) => {
    if (!get().writable) return
    const pin = get().pinNew
    const next = entries.reduce((list, entry) => {
      const pinned = pin ? pinIfNew(list, entry, seenIds) : entry
      seenIds.add(entry.id)
      return upsertSaved(list, pinned)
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
      const result = prepareSavedWorkspace(latest, inspection, useAgentAvailabilityStore.getState().availability, useShellAvailabilityStore.getState().availability)
      const taken = useAppStore.getState().workspaces.flatMap(w => collectLeaves(w.layout).map(l => l.terminalId))
      const reattach = reattachResolver(await detachedPanes(), taken)
      // Inspection can outlive a remote connection or race another session resume.
      if (canRestore && !canRestore()) return
      const claimed: string[] = []
      useAppStore.getState().restoreWorkspace(result.saved, leaf => {
        const live = reattach(leaf)
        if (live) claimed.push(live.terminalId)
        return live
      })
      takeDetached(claimed)
      get().save([{ ...result.saved, updatedAt: Date.now() }])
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
  openAutostart: async () => {
    const list = autoOpenList(get().entries)
    if (!list.length) { set({ autostarting: false }); return }
    set({ autostarting: true })
    try {
      // One after another: the navbar order then matches the startup order, and
      // each `open` keeps its own inspection + fallback warnings.
      // `open` resets the notice on entry, so collect each one or a later
      // success would hide why an earlier workspace did not open.
      const notices: string[] = []
      for (const saved of list) {
        await get().open(saved.id)
        const notice = get().notice
        if (notice) notices.push(`${saved.name}: ${notice}`)
      }
      if (notices.length) set({ notice: notices.join(' ') })
      const first = list.map(w => useAppStore.getState().workspaces.find(ws => ws.savedId === w.id)).find(Boolean)
      if (first) useAppStore.getState().setActiveWorkspace(first.id)
    } finally { set({ autostarting: false }) }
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
  if (hostPaneIds === on) return
  hostPaneIds = on
  sync?.refresh()
}
/** Pin an open workspace; flush first, since a fresh one may not be saved yet (debounced sync). */
export function setOpenWorkspaceAutoOpen(savedId: string, on: boolean): void {
  sync?.flush()
  useSavedWorkspacesStore.getState().setAutoOpen(savedId, on)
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
    void useSavedWorkspacesStore.getState().openAutostart()
  }
  const current = startSavedWorkspaceSync({ app: useAppStore, shell: () => useTerminalPrefStore.getState().shellId, paneIds: () => hostPaneIds, save: entries => useSavedWorkspacesStore.getState().save(entries) })
  sync = current
  void getTerminalHostSettings().then(s => setSavedPaneIds(s.enabled)).catch(() => undefined)
  const unpref = useTerminalPrefStore.subscribe((next, prev) => { if (next.shellId !== prev.shellId) current.refresh() })
  window.addEventListener('pagehide', current.flush)
  return () => { unpref(); window.removeEventListener('pagehide', current.flush); current.dispose(); if (sync === current) sync = undefined }
}
