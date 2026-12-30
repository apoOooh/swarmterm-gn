import { reconcileAttachments } from './tauri/remote-files'
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { Group, Panel, Separator } from 'react-resizable-panels'
import {
  DndContext,
  DragOverlay,
  MeasuringStrategy,
  pointerWithin,
  type CollisionDetection,
  type Modifier,
  useSensor,
  useSensors
} from '@dnd-kit/core'
import {
  useAppStore,
  selectFocusedTerminalId,
  focusedVisibleLeaf,
  selectWorkspaceByTerminalId,
  type Workspace as WorkspaceModel
} from '@/store/app-store'
import { useNavbarVisibilityStore } from '@/store/navbar-visibility-store'
import { useStatuslineStore } from '@/store/statusline-store'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useShellMarkStore } from '@/store/shell-mark-store'
import { useContextUsageStore } from '@/store/context-usage-store'
import { useAccountUsageStore } from '@/store/account-usage-store'
import { usePromptLibraryStore } from '@/store/prompt-library-store'
import { PromptLibraryDialog } from '@/components/Prompts/PromptLibraryDialog'
import { RoutinesDialog } from '@/components/Routines/RoutinesDialog'
import { useRoutineScheduler } from '@/components/Routines/routine-runtime'
import { useAccountSwitchScheduler } from '@/components/TerminalPane/account-switch-runtime'
import { usePoolWaitRuntime } from '@/components/TerminalPane/pool-wait-runtime'
import { usePoolRotationRuntime } from '@/components/TerminalPane/pool-rotation-runtime'
import { usePoolWrapupScheduler } from '@/components/TerminalPane/pool-wrapup-runtime'
import { useRoutineStore } from '@/store/routine-store'
import { matchConfiguredShortcut, useShortcutStore } from '@/store/shortcut-store'
import { ACTION_EVENT } from '@/lib/app-actions'
import { runWorkspaceMacro } from '@/lib/run-workspace-macro'
import { allocateAccounts } from '@/lib/agent-accounts'
import { startPoolUsagePoll, useAccountPoolStore } from '@/store/account-pool-store'
import { refreshClaudeEventLogin, useAgentAccountsStore } from '@/store/agent-accounts-store'
import { inspectSavedWorkspace } from '@/tauri/sessions'
import { jumpToAttention } from '@/lib/attention-jump'
import { collectLeaves, findLeaf } from '@/lib/layout-tree'
import { accountUsageKey } from '@/lib/account-usage'
import { runningClaudeAccounts } from '@/lib/pool-usage-poll'
import { templateById } from '@/lib/templates'
import { isMacPlatform, isWindowsPlatform } from '@/lib/platform'
import { ClearGuard, clearInputSequence } from '@/lib/clear-input'
import { shellFlavor } from '@/lib/agent-spawn-command'
import { setAgentPolicy, setChildPriority, setEnvPolicy, onCodexIsolationUnavailable, setInputDroppedHandler, writeTerminal } from '@/tauri/terminal'
import { useEnvPolicyStore } from '@/store/env-policy-store'
import { useAgentPolicyStore } from '@/store/agent-policy-store'
import { useAgentPrefStore } from '@/store/agent-pref-store'
import { exemptTerminalIds } from '@/lib/build-priority'
import { useBuildPriorityStore } from '@/store/build-priority-store'
import { useTerminalPrefStore } from '@/store/terminal-pref-store'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'

const clearGuard = new ClearGuard()
import { nextSystemChromeReveal, systemChromeOffset } from '@/lib/titlebar-chrome'
import { onFullscreenChanged } from '@/tauri/window'
import {
  disposeOrphanTerminals,
  focusTerminal,
  getTerminalAgentId,
  getTerminalAccountId,
  getTerminalSpawnId,
  getTerminalStatus,
  getTerminalCwd,
  getTerminalGeneration,
  isAnyTerminalFocused,
  noteAgentHook,
  refitAttachedTerminals,
  resetTerminalZoom
} from '@/lib/terminal-registry'
import { useHandoffStore } from '@/store/handoff-store'
import {
  describeFocusedElement,
  isEditableElement,
  shouldReturnFocus,
  FOCUS_RETURN_ATTR
} from '@/lib/terminal-focus'
import { GuardedPointerSensor } from '@/lib/dnd-sensors'
import { preferLayoutTargets } from '@/lib/layout-collision'
import { ghostBesideCursor } from '@/lib/drag-ghost'
import { resolveDragEnd, memberDisplayName, MEMBER_DRAG_PREFIX } from '@/lib/war-room-drop'
import { buildIntroText } from '@/lib/war-room-nudge'
import { startWarRoomDelivery } from '@/lib/war-room-delivery'
import { resolvePaneTitle } from '@/lib/pane-title'
import { paneLocationLabels } from '@/lib/pane-location'
import { DEFAULT_TEMPLATE_ID } from '@/lib/templates'
import { FileDropListener } from '@/components/FileDropListener'
import { FileDialog } from '@/components/Files/FileDialog'
import { usePaneIdentityDialogStore } from '@/store/pane-identity-dialog-store'
import { collectEditorCache } from '@/lib/files/editor-cache'
import { useDocumentStore } from '@/store/document-store'
import { useExplorerStore } from '@/store/explorer-store'
import { onFileChange } from '@/tauri/files'
import { registerCloseGuard } from '@/lib/close-guard'
import { confirmQuit, hostedPaneCount, onMcpServerExited, onQuitRequested, onVoicePipeError, onVoicePipeRecovered } from '@/tauri/app'
import { onSetupChanged } from '@/tauri/setup'
import { useSetupStatusStore } from '@/store/setup-status-store'
import { SETUP_ALERT_ID, nextSetupBellAction } from '@/lib/setup-status'
import { chooseQuit } from '@/lib/quit-flow'
import { fileDialog } from '@/store/file-dialog-store'
import { RightPanel, RightPanelPeek } from '@/components/RightPanel/RightPanel'
import { Navbar } from '@/components/Navbar/Navbar'
import { SettingsView } from '@/components/Settings/SettingsView'
import { FolderPicker } from '@/components/FolderPicker/FolderPicker'
import { HandoffDialog } from '@/components/TerminalPane/HandoffDialog'
import { TitleBar } from '@/components/TitleBar/TitleBar'
import { Workspace, PaneDragGhost } from '@/components/Workspace/Workspace'
import { FLOATING_LAYER_ID } from '@/lib/floating-panes'
import { Welcome } from '@/components/Welcome/Welcome'
import { SetupWizard } from '@/components/SetupWizard/SetupWizard'
import { useSetupWizardStore } from '@/store/setup-wizard-store'
import { WorkspaceTabs } from '@/components/WorkspaceTabs/WorkspaceTabs'
import { useBrowserStore } from '@/store/browser-store'
import { showMessage } from '@/tauri/dialog'
import { useGitStore, type RightPanelMode } from '@/store/git-store'
import { useRecentsStore } from '@/store/recents-store'
import { useAgentAvailabilityStore } from '@/store/agent-availability-store'
import { useShellAvailabilityStore } from '@/store/shell-availability-store'
import { useTerminalTitleStore } from '@/store/terminal-title-store'
import { useNotificationPrefStore } from '@/store/notification-pref-store'
import { startNotificationWatch } from '@/lib/notification-watch'
import { turnEventFor, turnKindEntry } from '@/lib/voice-turns'
import { onVoiceTurnKind, voiceTurnEvent } from '@/tauri/voice'
import { useNotificationCenterStore } from '@/store/notification-center-store'
import { HOLD_REASON_COPY } from '@/lib/notification-center'
import { startAgentStateMirror } from '@/lib/agent-state-mirror'
import { startGitRefreshWatch } from '@/lib/git-refresh'
import { reportAgentState, onAgentHook, onAgentContext, onAgentUsage } from '@/tauri/agent-state'
import { playChime } from '@/lib/notification-sound'
import { sendSystemNotification } from '@/tauri/notification'
import { useTerminalSearchStore } from '@/store/terminal-search-store'
import { useWarRoomStore } from '@/store/war-room-store'
import {
  warRoomJoin,
  warRoomPaneLabelsSet,
  warRoomLeave,
  warRoomRooms,
  onWarRoomEvent,
  onWarRoomDeliver,
  onWarRoomRooms
} from '@/tauri/warroom'
import { onPreviewOpen } from '@/tauri/preview'
import { onClipboardMedia, onMediaDetected, setClipboardMediaEnabled } from '@/tauri/files'
import { noteHookMedia } from '@/lib/media-passive'
import { useMediaPrefStore } from '@/store/media-pref-store'
import { MediaOverlay } from '@/components/Media/MediaOverlay'
import { CLIPBOARD_SOURCE, useMediaStore } from '@/store/media-store'
import { mediaKind } from '@/lib/media-gallery'
import { closePreview, openPreview, wirePreviewEvents } from '@/lib/preview-registry'
import { onWorktreeSpawn, onWorktreeRemoved } from '@/tauri/worktree'
import { showWindow } from '@/tauri/window'
import { onAgentSession } from '@/tauri/sessions'
import { wireSavedWorkspaces, flushSavedWorkspaces, useSavedWorkspacesStore } from '@/store/saved-workspaces-store'
import { stopAnnouncements, toggleDictation, wireVoice } from '@/lib/voice-wiring'
import { wirePromptResubmit } from '@/lib/prompt-resubmit-wiring'
import { useVoiceDictationStore } from '@/store/voice-dictation-store'
import { builtinSwitchedOn } from '@/lib/voice-dictation'
import { SavedWorkspaceNotice } from '@/components/Welcome/SavedWorkspaceNotice'
import type { CategoryId } from '@/components/Settings/SettingsView'
import { cleanupWhenResolved } from '@/lib/listener-cleanup'
import { staleKeys } from '@/lib/stale-sweep'
import { VOICE_ALERT_ID, codexIsolationEntry, createInputDropThrottle, inputDroppedEntry, mcpExitedEntry, voicePipeErrorEntry } from '@/lib/backend-alerts'
import { BuzzkeyUpdateToast } from '@/components/BuzzkeyUpdateToast'
import { useBuzzkeyUpdateStore } from '@/store/buzzkey-update-store'
import { BUILD_EDITION, editionFeatures, effectiveEdition } from '@/lib/edition'
import { usePolicyStore } from '@/store/policy-store'

// Platform never changes at runtime, so a module-level constant is fine.
const isMac = isMacPlatform()

/** Terminal ids referenced by any workspace's layout — the ones to keep alive. */
/** Leaf ids and terminal ids across every layout, from a single tree walk. */
function liveLayoutIds(workspaces: WorkspaceModel[]): { leaves: Set<string>; terminals: Set<string> } {
  const leaves = new Set<string>()
  const terminals = new Set<string>()
  for (const ws of workspaces) {
    for (const leaf of collectLeaves(ws.layout)) {
      leaves.add(leaf.id)
      terminals.add(leaf.terminalId)
    }
  }
  return { leaves, terminals }
}

function sameIds(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false
  for (const id of a) if (!b.has(id)) return false
  return true
}

// Dock tiles and snap slots sit on top of panes; let them win the hit test
// (lib/layout-collision.ts) so a drop on a tile splits instead of reordering.
const collisionDetection: CollisionDetection = (args) => preferLayoutTargets(pointerWithin(args))

// The dock picker and snap bar mount when a drag starts, i.e. after dnd-kit's
// drag-start measurement; re-measure while dragging so their droppables have
// real rects by the time the pointer reaches them.
const DND_MEASURING = { droppable: { strategy: MeasuringStrategy.Always } }

// Pane ghost rides beside the cursor instead of over the drop targets.
const ghostModifier: Modifier = ({ transform, activatorEvent, draggingNodeRect }) =>
  ghostBesideCursor(
    transform,
    activatorEvent && 'clientX' in activatorEvent ? (activatorEvent as PointerEvent) : null,
    draggingNodeRect
  )

// Lazy: the dialog's icon picker carries the list of every lucide icon,
// which only needs to load once someone opens it.
const PaneIdentityDialog = lazy(() =>
  import('@/components/TerminalPane/PaneIdentityDialog').then((m) => ({ default: m.PaneIdentityDialog }))
)

// A terminal id survives account switches. During a respawn the assigned
// profile may already have changed while the old PTY is still exiting.
function eventLeaf(terminalId: string, agentId: string, spawnId: string) {
  if (!spawnId || getTerminalStatus(terminalId).kind !== 'running' ||
      getTerminalSpawnId(terminalId) !== spawnId || getTerminalAgentId(terminalId) !== agentId) return
  const ws = selectWorkspaceByTerminalId(useAppStore.getState(), terminalId)
  const leaf = ws && collectLeaves(ws.layout).find(l => l.terminalId === terminalId)
  return leaf?.agentId === agentId && leaf.accountId === getTerminalAccountId(terminalId) ? leaf : undefined
}

export default function App({ onHydrated }: { onHydrated?: () => void | (() => void) } = {}): ReactElement {
  const macroRunning = useRef(false)
  useEffect(() => wireSavedWorkspaces(), [])
  // This effect cannot run before React commits and hydration has returned.
  useEffect(() => onHydrated?.(), [onHydrated])
  useEffect(() => {
    const listener = onAgentSession(e => {
      if (!eventLeaf(e.terminalId, e.agentId, e.spawnId)) return
      useAppStore.getState().recordPaneSession(e.terminalId, e.agentId, e.sessionId, e.spawnId)
      // The handoff's readiness proof: the target CLI itself reported in for
      // this pane (Rust matched spawn + agent); tagged with the live generation.
      useHandoffStore.getState().dispatch({ type: 'session', terminalId: e.terminalId, agentId: e.agentId, generation: getTerminalGeneration(e.terminalId) })
    })
    return () => { void listener.then(off => off()) }
  }, [])
  useEffect(() => {
    const guard = registerCloseGuard((ids) => useDocumentStore.getState().guardPanes(ids))
    const listener = onFileChange((change) => {
      void useExplorerStore.getState().changed(change)
      void useDocumentStore.getState().changed(change)
    })
    const quit = onQuitRequested(() => {
      const ids = useAppStore.getState().workspaces.flatMap((w) => collectLeaves(w.layout).map((l) => l.id))
      void (async () => {
        if (!await useDocumentStore.getState().guardPanes(ids)) return
        const choice = await chooseQuit(hostedPaneCount, fileDialog)
        if (choice === 'cancel') return
        // Flushed last: kept panes reattach by the saved terminalId (SWA-56).
        await flushSavedWorkspaces()
        await confirmQuit(choice === 'keep')
      })()
    })
    const beforeUnload = (event: BeforeUnloadEvent): void => {
      void flushSavedWorkspaces()
      if (Object.values(useDocumentStore.getState().documents).some((d) => d.dirty)) { event.preventDefault(); event.returnValue = '' }
    }
    window.addEventListener('beforeunload', beforeUnload)
    return () => { guard(); window.removeEventListener('beforeunload', beforeUnload); void listener.then((off) => off()); void quit.then((off) => off()) }
  }, [])
  const workspaces = useAppStore((s) => s.workspaces)
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspaceId)
  const welcomeFocused = useAppStore((s) => s.welcomeFocused)
  const openWelcome = useAppStore((s) => s.openWelcome)
  const closeWelcome = useAppStore((s) => s.closeWelcome)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const identityDialogOpen = usePaneIdentityDialogStore((s) => s.leafId !== null)
  const [settingsTab, setSettingsTab] = useState<CategoryId>('appearance')
  // Native full-screen state, owned here because both the header's traffic-light
  // inset and the system-chrome dodge below are driven by it.
  const [isFullscreen, setIsFullscreen] = useState(false)

  const gitPanelOpen = useGitStore((s) => s.panelOpen)

  const rightPanelVisible = gitPanelOpen

  // --- pane drag-and-drop: hoisted here (from Workspace.tsx) so the right
  // panel — a sibling of the workspace, not a descendant — can host the War
  // Room drop zone. See lib/war-room-drop.ts for the join/leave/reorder rule.
  const reorderPane = useAppStore((s) => s.reorderPane)
  const [draggingLeafId, setDraggingLeafId] = useState<string | null>(null)
  // Restore the right panel exactly as it was when a drag reveals it and the
  // drop lands elsewhere — revealing the zone must not permanently flip tabs.
  const panelBeforeDragRef = useRef<{ open: boolean; mode: RightPanelMode } | null>(null)
  const dndSensors = useSensors(
    useSensor(GuardedPointerSensor, { activationConstraint: { distance: 5 } })
  )
  const activeWs = workspaces.find((w) => w.id === activeWorkspaceId)
  const draggingLeaf =
    draggingLeafId && !draggingLeafId.startsWith(MEMBER_DRAG_PREFIX) && activeWs
      ? findLeaf(activeWs.layout, draggingLeafId)
      : null

  const restorePanelIfNoDrop = useCallback((): void => {
    const prior = panelBeforeDragRef.current
    panelBeforeDragRef.current = null
    if (!prior) return
    const git = useGitStore.getState()
    git.setMode(prior.mode)
    git.setPanelOpen(prior.open)
  }, [])

  const joinWarRoom = useCallback((leafId: string, roomId: string): void => {
    const st = useAppStore.getState()
    const ws = st.workspaces.find((w) => w.id === st.activeWorkspaceId)
    const leaf = ws ? findLeaf(ws.layout, leafId) : null
    if (!ws || !leaf) {
      restorePanelIfNoDrop() // no target pane — don't leave the panel flipped
      return
    }
    // Re-dropping a pane that's already a member of THIS room must not
    // re-enqueue the execute-shaped intro: that would burn another agent turn
    // for nothing. A pane dragged into a DIFFERENT room still arrives here
    // (not through moveMember, which only handles member-chip drags), so the
    // guard compares rooms rather than just membership.
    const priorRoomId = useWarRoomStore.getState().memberRoomId(leaf.terminalId)
    const alreadyMember = priorRoomId === roomId
    const resolvedAgent = leaf.agentId ?? DEFAULT_TEMPLATE_ID
    // 'terminal' is the plain shell template — a member, but never nudged and
    // never an execute target (the backend enforces the latter).
    const agentId = resolvedAgent === DEFAULT_TEMPLATE_ID ? undefined : resolvedAgent
    const cwd = getTerminalCwd(leaf.terminalId) ?? leaf.cwd ?? ws.cwd
    // Folder-disambiguated: two joined panes running the same agent (e.g. two
    // "Claude Code" instances) would otherwise show identical chips and
    // "Claude Code → Claude Code" transcript rows with no way to tell them
    // apart. Computed AFTER cwd is resolved above.
    const displayName = memberDisplayName(
      resolvePaneTitle(resolvedAgent, useTerminalTitleStore.getState().titles[leaf.terminalId], leaf.name),
      cwd
    )
    const st2 = useWarRoomStore.getState()
    const peers = (st2.membersByRoom[roomId] ?? [])
      .filter((m) => m.terminalId !== leaf.terminalId)
      .map((m) => m.name)
    const roomName = st2.rooms.find((r) => r.roomId === roomId)?.name ?? 'War Room'
    void warRoomJoin({ roomId, terminalId: leaf.terminalId, agentId, cwd, displayName })
      .then(() => {
        // Same event-vs-response ordering guarantee as moveMember's
        // enqueueIntro below (see its comment): if this join was itself a
        // move (priorRoomId !== roomId), the old room's Leave has already
        // applied by the time we get here, so this enqueue lands clean.
        if (agentId && !alreadyMember) {
          useWarRoomStore.getState().enqueueIntro(leaf.terminalId, buildIntroText(roomName, peers))
        }
        useGitStore.getState().setMode('warroom')
        panelBeforeDragRef.current = null // drop landed — keep the panel on War Room
      })
      .catch((e) => {
        console.warn('war room join failed:', e)
        restorePanelIfNoDrop() // join failed — don't leave the panel flipped to War Room
      })
  }, [restorePanelIfNoDrop])

  const moveMember = useCallback((terminalId: string, roomId: string): void => {
    const st = useWarRoomStore.getState()
    const fromRoom = st.memberRoomId(terminalId)
    const member =
      fromRoom !== null ? st.membersByRoom[fromRoom]?.find((m) => m.terminalId === terminalId) : undefined
    if (!member) return
    const peers = (st.membersByRoom[roomId] ?? []).map((m) => m.name)
    const roomName = st.rooms.find((r) => r.roomId === roomId)?.name ?? 'War Room'
    void warRoomJoin({
      roomId,
      terminalId,
      agentId: member.agentId ?? undefined,
      cwd: member.cwd,
      displayName: member.name
    })
      .then(() => {
        // A move resets the handshake (new room, new pending state); the
        // backend reconnects it on join when the pane's MCP client was
        // already seen, and the intro introduces the new peers.
        //
        // Ordering note — the first place in this file where event-vs-response
        // ordering is load-bearing, hence written down: the backend emits this
        // terminal's Leave(oldRoom) then Join(newRoom) BEFORE the `war_room_join`
        // invoke resolves, and Tauri delivers both events through the same
        // web-content queue ahead of the response. So by the time this .then
        // runs, applyEvent's 'leave' branch has already cleared this terminal's
        // queue — the enqueueIntro below can't be swallowed by its own move.
        if (member.agentId) {
          useWarRoomStore.getState().enqueueIntro(terminalId, buildIntroText(roomName, peers))
        }
      })
      .catch((e) => console.warn('war room move failed:', e))
  }, [])

  function handleDragStart(id: string): void {
    setDraggingLeafId(id)
    if (id.startsWith(MEMBER_DRAG_PREFIX)) return
    const git = useGitStore.getState()
    panelBeforeDragRef.current = { open: git.panelOpen, mode: git.mode }
    git.setMode('warroom') // reveal the drop zone while the pane is in flight
  }

  function handleDragEnd(activeId: string, overId: string | null): void {
    setDraggingLeafId(null)
    const st = useWarRoomStore.getState()
    const action = resolveDragEnd(activeId, overId, {
      activeRoomId: st.activeRoomId,
      memberRoomId: st.memberRoomId
    })
    if (action.kind === 'join') {
      joinWarRoom(action.leafId, action.roomId)
      return
    }
    if (action.kind === 'move') {
      moveMember(action.terminalId, action.roomId)
      return
    }
    restorePanelIfNoDrop()
    if (action.kind === 'reorder') reorderPane(action.activeLeafId, action.overLeafId)
    else if (action.kind === 'dock') useAppStore.getState().dockPane(action.fromLeafId, action.toLeafId, action.side)
    else if (action.kind === 'snap') useAppStore.getState().applySnapLayout(action.leafId, action.presetId, action.slot)
    else if (action.kind === 'leave') void warRoomLeave(action.terminalId)
  }

  const noWorkspaces = workspaces.length === 0
  const autostarting = useSavedWorkspacesStore((s) => s.autostarting)
  // Welcome starts focused. Wait for startup inspection before showing it
  // in an empty window, including when every workspace failed to open.
  const showWelcome = noWorkspaces ? !autostarting : welcomeFocused
  const welcomeClosable = !noWorkspaces

  useEffect(() => {
    void showWindow()
    useRecentsStore.getState().hydrate()
    useShortcutStore.getState().hydrate()
    void useAgentAccountsStore.getState().refresh()
    void useAccountPoolStore.getState().refresh()
    void useAgentAvailabilityStore.getState().refresh()
    void useShellAvailabilityStore.getState().refresh()
    void useStatuslineStore.getState().sync()
    // SWA-83: the setup assistant for a new install (Rust decides, the
    // renderer adds localStorage from an older one).
    void useSetupWizardStore.getState().boot()
  }, [])

  // SWA-123: pooled Claude profiles without a running pane (or whose panes
  // stopped reporting); panes report their own usage through Swarmterm's
  // Claude Code mod. Only once the policy says pools are not locked (the
  // backend refuses the call then as well).
  useEffect(() => {
    let stop: (() => void) | undefined
    let cancelled = false
    void usePolicyStore.getState().load().then((policy) => {
      if (cancelled || policy.disableAccountPool) return
      stop = startPoolUsagePoll(() =>
        runningClaudeAccounts(useAppStore.getState().workspaces.flatMap(ws => collectLeaves(ws.layout))
          .filter(l => getTerminalStatus(l.terminalId).kind === 'running' && getTerminalAgentId(l.terminalId) === 'claude-code' &&
            getTerminalAccountId(l.terminalId) === l.accountId)))
    }).catch((err) => console.warn('[pool-usage] not started:', err))
    return () => {
      cancelled = true
      stop?.()
    }
  }, [])

  // The assistant replaces Settings when opened from it ("Run again").
  const wizardOpen = useSetupWizardStore((s) => s.open)
  useEffect(() => {
    if (wizardOpen) setSettingsOpen(false)
  }, [wizardOpen])

  // SWA-90: agents see the same "Pane 2 · Backend" in list_peers as the user
  // in the War Room. Pushed only when a label actually changes (the layout
  // store changes on every resize/focus; the labels rarely do).
  useEffect(() => {
    let last = ''
    const push = (workspaces: Parameters<typeof paneLocationLabels>[0]): void => {
      const labels = paneLocationLabels(workspaces)
      const key = JSON.stringify(labels)
      if (key === last) return
      last = key
      void warRoomPaneLabelsSet(labels).catch((e) => console.warn('war_room_pane_labels_set failed', e))
    }
    push(useAppStore.getState().workspaces)
    return useAppStore.subscribe((s, prev) => {
      if (s.workspaces !== prev.workspaces) push(s.workspaces)
    })
  }, [])

  // Esc closes the Welcome page when it's closeable and Settings isn't covering it.
  useEffect(() => {
    if (!showWelcome || !welcomeClosable || settingsOpen) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') closeWelcome()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [showWelcome, welcomeClosable, settingsOpen, closeWelcome])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent, requestedAction?: string): void => {
      if (!requestedAction && (e.isComposing || document.activeElement?.closest('[role="dialog"],[role="menu"]'))) return
      if (!requestedAction && e.repeat) {
        // Held app chords stay owned without repeating their action or leaking
        // control bytes through xterm's gate into the focused shell.
        if (isAnyTerminalFocused() && matchConfiguredShortcut(e, isMac)) e.preventDefault()
        return
      }
      // Esc exits broadcast mode (which clears the group).
      if (e.key === 'Escape') {
        // ModeratorComposer also treats Escape as its own gesture (blur, hand
        // the keyboard back to the terminal) — but this listener is capture-
        // phase on `window`, so it runs BEFORE the composer's own keydown
        // handler and a `stopPropagation()` there can't stop it. Without this
        // guard, pressing Esc to leave the composer would also blow away a
        // hand-built broadcast group with no undo.
        //
        // shouldReturnFocus alone is not enough: it treats every <textarea>
        // as owning the keyboard (see terminal-focus.ts), and xterm's own
        // hidden input IS a <textarea> — so gating on it alone would ALSO
        // swallow Escape while a terminal has focus, which is the ordinary,
        // overwhelmingly common way this shortcut gets used (you exit
        // broadcast mode from inside the terminal you were typing into).
        // isAnyTerminalFocused() carves that one case back out; every OTHER
        // editable widget (the composer, a rename field, an open menu) still
        // blocks the toggle exactly as shouldReturnFocus already decides.
        if (!isAnyTerminalFocused() && !shouldReturnFocus(describeFocusedElement(document.activeElement))) {
          return
        }
        const st = useAppStore.getState()
        const ws = st.workspaces.find((w) => w.id === st.activeWorkspaceId)
        if (ws?.broadcastActive) {
          e.preventDefault()
          st.toggleBroadcast()
          return
        }
      }
      // Cmd+B / Cmd+Shift+B / Cmd+F / Cmd+Shift+J on mac, Ctrl+B /
      // Ctrl+Shift+B / Ctrl+F / Ctrl+Shift+J elsewhere. If these bindings
      // change, update src/lib/keybindings.ts.
      const action = requestedAction ?? matchConfiguredShortcut(e, isMac)
      if (!action) return
      if (action.startsWith('macro:')) {
        if (!requestedAction && !isAnyTerminalFocused() && !shouldReturnFocus(describeFocusedElement(document.activeElement))) return
        e.preventDefault()
        if (macroRunning.current) return
        const macro = useShortcutStore.getState().macros.find(m => m.id === action)
        if (!macro) return
        macroRunning.current = true
        setSettingsOpen(false)
        let probes: Promise<void> | undefined
        void runWorkspaceMacro(macro, {
          prepare: async step => {
            // All recipes share one fresh metadata probe; each proposed pane
            // still gets its own folder/profile inspection before any action.
            await (probes ??= Promise.all([
              useAgentAvailabilityStore.getState().refresh(),
              useAgentAccountsStore.getState().refresh()
            ]).then(() => {}))
            const accounts = useAgentAccountsStore.getState()
            if (accounts.error) throw new Error(accounts.error)
            const st = useAppStore.getState()
            const cwd = step.cwd || st.workspaces.find(w => w.id === st.activeWorkspaceId)?.cwd || st.welcomeFolder
            if (!cwd) throw new Error('Choose an existing folder for this custom action.')
            if (step.agentIds.some(id => useAgentAvailabilityStore.getState().availability[id] === false)) throw new Error('A requested agent CLI is unavailable.')
            const accountIds = allocateAccounts(step.agentIds, accounts.accounts, {}) // recipes start on Default
            const inspection = await inspectSavedWorkspace(cwd, step.agentIds.map((agentId, i) => ({ cwd, agentId, accountId: accountIds[i] })))
            if (!inspection.rootAvailable) throw new Error('Choose an existing folder for this custom action.')
            if (inspection.panes.some(p => !p.directoryAvailable || p.accountAvailable === false)) throw new Error('A requested account profile or configuration folder is unavailable.')
            return () => useAppStore.getState().createWorkspace({ cwd, agentIds: step.agentIds, terminalCount: step.agentIds.length, accountIds })
          },
          action: id => onKeyDown(new KeyboardEvent('keydown'), id)
        }).catch(err => { useShortcutStore.setState({ error: String(err) }); void showMessage(String(err), { title: 'Custom action', kind: 'error' }) }).finally(() => { macroRunning.current = false })
        return
      }
      if (action === 'open-settings') { e.preventDefault(); setSettingsOpen(true); return }
      if (action === 'open-prompts') { e.preventDefault(); usePromptLibraryStore.getState().setOpen(true); return }
      if (action === 'open-routines') { e.preventDefault(); useRoutineStore.getState().setOpen(true); return }
      if (action === 'new-workspace') { e.preventDefault(); useAppStore.getState().openWelcome(); return }
      const state = useAppStore.getState()
      const workspace = state.workspaces.find(w => w.id === state.activeWorkspaceId)
      if (['save-file','cycle-markdown'].includes(action)) {
        const pane = workspace ? useDocumentStore.getState().panes[workspace.focusedLeafId] : undefined
        const doc = pane?.active ? useDocumentStore.getState().documents[pane.active] : undefined
        if (!doc || !requestedAction && (state.welcomeFocused || pane?.keyboard !== 'file' || !document.activeElement?.closest('[data-keyboard-owner="editor"]'))) return
        e.preventDefault()
        if (action === 'save-file') void useDocumentStore.getState().save(doc.key)
        else if (/\.(md|markdown|svg|html?)$/i.test(doc.path)) useDocumentStore.getState().mode(doc.key, doc.mode === 'editor' ? 'split' : doc.mode === 'split' ? 'preview' : 'editor')
        return
      }
      if (['next-workspace','previous-workspace'].includes(action)) {
        if (!requestedAction && !isAnyTerminalFocused() && !shouldReturnFocus(describeFocusedElement(document.activeElement))) return
        if (!workspace) return
        e.preventDefault(); const index = state.workspaces.indexOf(workspace)
        state.setActiveWorkspace(state.workspaces[(index + (action === 'next-workspace' ? 1 : state.workspaces.length - 1)) % state.workspaces.length].id); return
      }
      if (['split-horizontal','split-vertical','close-pane','close-workspace','tidy-layout','next-pane','previous-pane','select-all-broadcast','clear-broadcast'].includes(action)) {
        if (!workspace || state.welcomeFocused || !requestedAction && !isAnyTerminalFocused() && !shouldReturnFocus(describeFocusedElement(document.activeElement))) return
        e.preventDefault()
        if (action === 'split-horizontal' || action === 'split-vertical') state.splitPane(workspace.focusedLeafId, action === 'split-horizontal' ? 'horizontal' : 'vertical')
        else if (action === 'close-pane') state.closePane(workspace.focusedLeafId)
        else if (action === 'close-workspace') state.closeWorkspace(workspace.id)
        else if (action === 'tidy-layout') state.tidyLayout(workspace.id)
        else if (action === 'select-all-broadcast') state.selectAllBroadcast()
        else if (action === 'clear-broadcast') state.clearBroadcast()
        else { const leaves = collectLeaves(workspace.layout), index = leaves.findIndex(l => l.id === workspace.focusedLeafId); state.setFocusedLeaf(leaves[(index + (action === 'next-pane' ? 1 : leaves.length - 1)) % leaves.length].id) }
        return
      }
      if (action === 'focus-explorer') {
        e.preventDefault()
        useNavbarVisibilityStore.setState({ visible: true })
        useExplorerStore.setState({ visible: true })
        requestAnimationFrame(() => window.dispatchEvent(new Event('swarmterm:focus-explorer')))
        return
      }
      if (action === 'toggle-broadcast') {
        e.preventDefault()
        useAppStore.getState().toggleBroadcast()
        return
      }
      if (action === 'toggle-navbar') {
        e.preventDefault()
        useNavbarVisibilityStore.getState().toggle()
        return
      }
      if (action === 'find-in-terminal') {
        // Same "does something else legitimately own the keyboard" guard as
        // the broadcast-Esc handler above: stand down while the composer, a
        // rename field, or an open menu has focus. isAnyTerminalFocused()
        // still carves the terminal itself back out, and re-covers the case
        // where the overlay is already open but the user clicked back into
        // the terminal — open() below is idempotent, so this just re-focuses
        // the existing find input.
        if (!requestedAction && !isAnyTerminalFocused() && !shouldReturnFocus(describeFocusedElement(document.activeElement))) {
          return
        }
        const terminalId = selectFocusedTerminalId(useAppStore.getState())
        if (terminalId) {
          e.preventDefault()
          useTerminalSearchStore.getState().open(terminalId)
          return
        }
      }
      if (action === 'toggle-zoom') {
        if (!requestedAction && !isAnyTerminalFocused() && !shouldReturnFocus(describeFocusedElement(document.activeElement))) return
        const st = useAppStore.getState()
        const ws = st.workspaces.find((w) => w.id === st.activeWorkspaceId)
        if (!ws || st.welcomeFocused) return
        e.preventDefault()
        st.toggleZoom(ws.focusedLeafId)
        return
      }
      if (action === 'dictate') {
        // Built-in speech (SWA-38). Stopping always works — the user may have
        // clicked elsewhere while speaking; starting needs the keyboard on a
        // terminal (Rust pins whichever pane owns it). Switched off = not
        // claimed, the key reaches the pane as before. Switched on without
        // the selected model on disk IS claimed: Rust answers model-missing
        // and the bell says so, instead of the key silently doing nothing.
        const dictation = useVoiceDictationStore.getState()
        const recording = dictation.dictation.phase === 'recording'
        if (!recording && (!builtinSwitchedOn(dictation.settings) || state.welcomeFocused)) return
        if (!recording && !requestedAction && !isAnyTerminalFocused() && !shouldReturnFocus(describeFocusedElement(document.activeElement))) return
        e.preventDefault()
        toggleDictation()
        return
      }
      if (action === 'stop-announcement') {
        // Only claimed while Swarmterm speaks announcements; off, Ctrl+Shift+M
        // stays the pane's.
        if (!useVoiceDictationStore.getState().settings?.speakTurns) return
        e.preventDefault()
        stopAnnouncements()
        return
      }
      if (action === 'drawer-pane') {
        // Same gate as toggle-zoom: only when the keyboard belongs to a
        // terminal (or bare chrome), never while typing in an input.
        if (!isAnyTerminalFocused() && !shouldReturnFocus(describeFocusedElement(document.activeElement))) return
        const st = useAppStore.getState()
        const ws = st.workspaces.find((w) => w.id === st.activeWorkspaceId)
        if (!ws || st.welcomeFocused) return
        e.preventDefault()
        st.drawerPane(ws.focusedLeafId)
        return
      }
      if (action === 'reset-terminal-zoom') {
        if (!requestedAction && !isAnyTerminalFocused()) return
        const terminalId = selectFocusedTerminalId(useAppStore.getState())
        if (terminalId && resetTerminalZoom(terminalId)) e.preventDefault()
        return
      }
      if (action === 'clear-input') {
        // Only while a terminal itself has the keyboard: in an input field the
        // browser's own Ctrl+Shift+Backspace behaviour is what the user wants.
        if (!isAnyTerminalFocused()) return
        const st = useAppStore.getState()
        const terminalId = selectFocusedTerminalId(st)
        const ws = st.workspaces.find((w) => w.id === st.activeWorkspaceId)
        const leaf = ws ? collectLeaves(ws.layout).find((l) => l.terminalId === terminalId) : undefined
        if (!terminalId || !leaf) return
        e.preventDefault()
        // Focused pane only, never the broadcast group: clearing is a repair,
        // not something to fan out. The guard keeps a held key from turning
        // one Ctrl+C into the double press that quits an agent.
        if (!clearGuard.allow(terminalId)) return
        const flavor = shellFlavor(leaf.shellId ?? useTerminalPrefStore.getState().shellId, isWindowsPlatform())
        void writeTerminal(terminalId, clearInputSequence(leaf.agentId, flavor)).catch(console.warn)
        useTerminalTypingStore.getState().clearTyping(terminalId)
        return
      }
      if (action === 'jump-to-attention') {
        // Same stand-down as find: never yank focus out of the composer, a
        // rename field, a menu, or the Settings overlay.
        if (!requestedAction && !isAnyTerminalFocused() && !shouldReturnFocus(describeFocusedElement(document.activeElement))) {
          return
        }
        // An owned chord remains claimed even without a target. A rebound
        // Ctrl+J must never become a line feed that submits pending shell input.
        e.preventDefault()
        jumpToAttention()
        return
      }
    }
    const onAction = (event: Event): void => { const id = (event as CustomEvent<unknown>).detail; if (typeof id === 'string') onKeyDown(new KeyboardEvent('keydown'), id) }
    window.addEventListener(ACTION_EVENT, onAction)
    window.addEventListener('keydown', onKeyDown, { capture: true })
    return () => { window.removeEventListener('keydown', onKeyDown, { capture: true }); window.removeEventListener(ACTION_EVENT, onAction) }
  }, [])

  // --- keyboard focus belongs to the terminal -----------------------------
  // The shell owns the keyboard; app chrome only borrows it. dnd-kit makes its
  // drag nodes focusable (tabIndex 0 on tabs, navbar items, pane roots), so a
  // click parks DOM focus on chrome and every keystroke is dropped until the
  // user clicks back into the pane — and a Tab (shell completion) walks the
  // focus ring across the tab titles instead. These three effects hand focus
  // back; see `lib/terminal-focus.ts`.

  // Read inside the window listeners below, which are registered once and must
  // not capture a stale value.
  const settingsOpenRef = useRef(settingsOpen)
  settingsOpenRef.current = settingsOpen

  // Voice dictation (SWA-12): answers Rust's focus/insert requests.
  useEffect(() => wireVoice(() => settingsOpenRef.current), [])
  // SWA-88: prompts data-shield blocked come back masked into their pane.
  useEffect(() => wirePromptResubmit(), [])

  /** Focus the active workspace's focused terminal, unless something is typing. */
  const returnFocusToTerminal = useCallback(() => {
    // Settings is a modal without a focus trap: its Esc handler lives on the
    // document, so it keeps working — but pulling focus behind it would type
    // the user's keystrokes into the shell while they look at the dialog.
    if (settingsOpenRef.current) return
    if (useAppStore.getState().welcomeFocused) return
    const appState = useAppStore.getState()
    const workspace = appState.workspaces.find((w) => w.id === appState.activeWorkspaceId)
    const pane = workspace ? useDocumentStore.getState().panes[workspace.focusedLeafId] : undefined
    // A text field the user is typing in (e.g. a workspace rename input) keeps
    // the keyboard — checked before the editor branch, which would otherwise
    // steal focus mid-edit, blur the input and commit a half-typed name.
    if (isEditableElement(document.activeElement)) return
    if (pane?.active && pane.keyboard === 'file') {
      if (document.activeElement?.closest('[role="dialog"],[role="menu"],[data-keyboard-owner="explorer"]')) return
      window.dispatchEvent(new Event('swarmterm:focus-editor'))
      return
    }
    if (!shouldReturnFocus(describeFocusedElement(document.activeElement))) return
    const terminalId = selectFocusedTerminalId(useAppStore.getState())
    if (terminalId) focusTerminal(terminalId)
  }, [])

  /**
   * Same, but scheduled to land after everyone else's focus work: Radix menus
   * and the rename input claim focus on a timeout, and dnd-kit re-focuses the
   * dragged node in a requestAnimationFrame when a drag ends. Running last is
   * what lets the activeElement check above be trusted — if a menu or an input
   * legitimately took the keyboard, it already holds it by now.
   */
  const deferReturnFocusToTerminal = useCallback(() => {
    requestAnimationFrame(() => setTimeout(returnFocusToTerminal, 0))
  }, [returnFocusToTerminal])

  // 1. Landing on a workspace: switching tabs, leaving Welcome, closing
  //    Settings. Workspaces stay mounted (see the render below), so the target
  //    pane never remounts and TerminalPane's isFocused effect never re-runs —
  //    nothing else would pull focus off the tab that was clicked. Deferred so
  //    it also beats Radix restoring focus to the Settings trigger on close.
  useEffect(() => {
    if (showWelcome || settingsOpen) return
    deferReturnFocusToTerminal()
  }, [activeWorkspaceId, showWelcome, settingsOpen, deferReturnFocusToTerminal])

  // 2. Pointer gestures on chrome that has no keyboard use of its own — every
  //    region marked `data-focus-return`: title bar, sidebar, tab strip, panes
  //    and their split separators. `pointerup` (not just `click`)
  //    because a finished drag swallows the click — and dnd-kit's own
  //    focus-restore would otherwise leave the keyboard on the dragged tab.
  //    `click` is kept alongside it for keyboard-activated buttons, which fire
  //    no pointer events; a double return-focus is a harmless no-op.
  useEffect(() => {
    const onPointerUp = (event: Event): void => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (target.closest(`[${FOCUS_RETURN_ATTR}]`) === null) return
      deferReturnFocusToTerminal()
    }
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('click', onPointerUp)
    return () => {
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('click', onPointerUp)
    }
  }, [deferReturnFocusToTerminal])

  // 3. Regaining the window — close-to-tray, Cmd+Tab, or a click on the title
  //    bar. The webview restores focus to whatever held it last, which after a
  //    tray round-trip is the document body.
  useEffect(() => {
    window.addEventListener('focus', deferReturnFocusToTerminal)
    return () => window.removeEventListener('focus', deferReturnFocusToTerminal)
  }, [deferReturnFocusToTerminal])

  // While the window is occluded (alt-tab away on Windows, tray round-trip) a
  // ResizeObserver tick can fit a pane against a near-zero layout and collapse
  // it to the FitAddon's 2×1 minimum; the container's real size never changes
  // afterwards, so nothing re-fires the observer and the pane stays wrapped at
  // 2 columns. Re-measure every attached pane whenever the user comes back.
  useEffect(() => {
    const refit = (): void => {
      if (document.visibilityState === 'hidden') return
      refitAttachedTerminals()
    }
    window.addEventListener('focus', refit)
    document.addEventListener('visibilitychange', refit)
    return () => {
      window.removeEventListener('focus', refit)
      document.removeEventListener('visibilitychange', refit)
    }
  }, [])

  // A done badge means "finished while you weren't looking" — so it clears
  // the moment the pane is actually being looked at: focus changes within
  // the app (store subscription covers setFocusedLeaf AND workspace
  // switches) and the window regaining OS focus. Watched-ness at completion
  // time is judged inside the store publish; this effect handles the other
  // direction — the user coming TO an already-done pane.
  useEffect(() => {
    const markFocusedSeen = (): void => {
      if (!document.hasFocus()) return
      const terminalId = selectFocusedTerminalId(useAppStore.getState())
      if (terminalId) useAgentStateStore.getState().markSeen(terminalId)
    }
    markFocusedSeen()
    // Store ticks only matter when they move focus to another terminal.
    const unsubscribe = useAppStore.subscribe((state, prev) => {
      if (selectFocusedTerminalId(state) !== selectFocusedTerminalId(prev)) markFocusedSeen()
    })
    window.addEventListener('focus', markFocusedSeen)
    return () => {
      unsubscribe()
      window.removeEventListener('focus', markFocusedSeen)
    }
  }, [])

  // --- macOS full screen: get out from under the auto-hiding system chrome ---
  // In full screen macOS slides the menu bar + titlebar down ON TOP of the app
  // the moment the pointer touches the top edge of the screen, burying our
  // header and half the tab strip. The pointer is the only signal a webview
  // gets, and it is enough: shift the app down by the band the OS is about to
  // occupy, so the revealed chrome lands in empty space (see lib/titlebar-chrome).
  const [systemChromeRevealed, setSystemChromeRevealed] = useState(false)

  useEffect(() => {
    if (!isMac) return // no auto-hiding titlebar to dodge off macOS
    return cleanupWhenResolved(onFullscreenChanged(setIsFullscreen), 'fullscreen')
  }, [])

  useEffect(() => {
    if (!isMac || !isFullscreen) {
      setSystemChromeRevealed(false)
      return
    }
    const onMove = (e: MouseEvent): void => {
      setSystemChromeRevealed((prev) => nextSystemChromeReveal(prev, e.clientY))
    }
    window.addEventListener('mousemove', onMove)
    return () => window.removeEventListener('mousemove', onMove)
  }, [isFullscreen])

  const chromeOffset = systemChromeOffset(isMac, isFullscreen, systemChromeRevealed)

  // The pane id survives PTY replacement. Include parked and background
  // leaves and serialize snapshots so a late close cannot overtake a reopen.
  useEffect(() => {
    let pending = Promise.resolve()
    let last: Set<string> | undefined
    let disposed = false
    function sync(force = false) {
      const leaves = new Set(useAppStore.getState().workspaces.flatMap(w => collectLeaves(w.layout).map(l => l.uploadOwner ?? l.id)))
      if (!force && last && sameIds(last, leaves)) return
      last = leaves
      pending = pending.then(async () => {
        if (!disposed && leaves === last) await reconcileAttachments([...leaves])
      }).catch(() => { /* Retry on the next sweep. */ })
    }
    const stop = useAppStore.subscribe((next, prev) => {
      if (next.workspaces !== prev.workspaces) sync()
    })
    const timer = window.setInterval(() => sync(true), 30000)
    sync()
    return () => { disposed = true; stop(); clearInterval(timer) }
  }, [])

  // Kill orphaned PTYs and close previews when terminals leave all layouts.
  useEffect(() => {
    // Ids already asked to leave the War Room, so a stale member isn't re-sent
    // warRoomLeave on every layout tick until the room event removes it.
    const leaving = new Set<string>()
    let lastLeaves: Set<string> | undefined
    let live: Set<string> | undefined

    // Cheap sweeps (O(entries) over small terminalId-keyed maps): run on every
    // layout change AND whenever those stores change, so an entry that arrives
    // late for an already-closed pane is dropped even if the layout is stable.
    const sweepPreviews = (): void => {
      if (live) for (const id of staleKeys(Object.keys(useBrowserStore.getState().previews), live)) closePreview(id)
    }
    // Titles are keyed by terminalId outside the layout tree (see
    // terminal-title-store) — sweep them the same way previews are, or a
    // closed pane's title lingers in the store for the rest of the session.
    const sweepTitles = (): void => {
      if (!live) return
      const { titles, clearTitle } = useTerminalTitleStore.getState()
      for (const id of staleKeys(Object.keys(titles), live)) clearTitle(id)
    }
    // War Room members whose terminal left every layout: the Rust auto-leave
    // on pty death normally beats us here — this sweep is the belt-and-braces
    // for any path that drops a pane without killing it. Iterate every room's
    // slice, not just the room shown in the panel.
    const sweepWarRoom = (): void => {
      if (!live) return
      const rooms = Object.values(useWarRoomStore.getState().membersByRoom)
      // Forget ids whose member is gone, so the set can't grow forever and a
      // terminal id that rejoins later is swept again.
      const present = new Set(rooms.flatMap((ms) => ms.map((m) => m.terminalId)))
      for (const id of leaving) if (!present.has(id)) leaving.delete(id)
      for (const ms of rooms) {
        for (const m of ms) {
          if (live.has(m.terminalId) || leaving.has(m.terminalId)) continue
          const id = m.terminalId
          leaving.add(id)
          // Rejects when the backend already auto-left the member (the room
          // event then removes it). Drop the id so a real failure is retried
          // on the next sweep instead of being suppressed forever.
          warRoomLeave(id).catch(() => { leaving.delete(id) })
        }
      }
    }

    const unsubs = [
      useAppStore.subscribe((state, prev) => {
        // Liveness only changes with the workspaces array; skip other ticks.
        if (state.workspaces === prev.workspaces) return
        const ids = liveLayoutIds(state.workspaces)
        // Expensive part: skipped when a reorder/resize keeps the same panes.
        if (!(lastLeaves && live && sameIds(ids.leaves, lastLeaves) && sameIds(ids.terminals, live))) {
          useDocumentStore.getState().collect(ids.leaves)
          collectEditorCache(new Set(Object.keys(useDocumentStore.getState().documents)))
          disposeOrphanTerminals(ids.terminals)
        }
        lastLeaves = ids.leaves
        live = ids.terminals
        sweepPreviews()
        sweepTitles()
        sweepWarRoom()
      }),
      useBrowserStore.subscribe((s, p) => { if (s.previews !== p.previews) sweepPreviews() }),
      useTerminalTitleStore.subscribe((s, p) => { if (s.titles !== p.titles) sweepTitles() }),
      useWarRoomStore.subscribe((s, p) => { if (s.membersByRoom !== p.membersByRoom) sweepWarRoom() })
    ]
    return () => { for (const u of unsubs) u() }
  }, [])

  // Backend service failures surface in the notification center (bell).
  useEffect(() => {
    const center = useNotificationCenterStore.getState
    const cleanups = [
      cleanupWhenResolved(onMcpServerExited((reason) => center().add(mcpExitedEntry(reason, Date.now()))), 'mcp:server-exited'),
      cleanupWhenResolved(onVoicePipeError((p) => center().add(voicePipeErrorEntry(p, Date.now()))), 'voice:pipe-error'),
      cleanupWhenResolved(onVoicePipeRecovered(() => center().markTerminalRead(VOICE_ALERT_ID, ['backend'])), 'voice:pipe-recovered'),
      // SWA-58: a Claude turn that failed or was stopped (Rust says it; the
      // bell keeps it). The chime follows the user's sound pref like any other.
      cleanupWhenResolved(onVoiceTurnKind((e) => {
        center().add(turnKindEntry(e, useTerminalTitleStore.getState().titles[e.terminalId] ?? '', Date.now()))
        if (e.kind === 'error' && useNotificationPrefStore.getState().prefs.sound) playChime('attention')
      }), 'voice:turn-kind')
    ]
    // A pane whose program stopped reading input: its pty queue is full and
    // the write was dropped (Rust write_terminal), so say so instead of
    // losing the paste silently.
    const allowInputAlert = createInputDropThrottle()
    const paneLabel = (terminalId: string): string => {
      const ws = selectWorkspaceByTerminalId(useAppStore.getState(), terminalId)
      const leaf = ws && collectLeaves(ws.layout).find((l) => l.terminalId === terminalId)
      return leaf ? `${templateById(leaf.agentId ?? 'terminal').name} (${ws.name})` : 'A pane'
    }
    setInputDroppedHandler((terminalId) => {
      if (!allowInputAlert(terminalId, Date.now())) return
      center().add(inputDroppedEntry(paneLabel(terminalId), Date.now()))
    })
    cleanups.push(
      cleanupWhenResolved(
        onCodexIsolationUnavailable((terminalId) => center().add(codexIsolationEntry(paneLabel(terminalId), Date.now()))),
        'codex:isolation-unavailable'
      )
    )
    return () => {
      setInputDroppedHandler(undefined)
      for (const c of cleanups) c()
    }
  }, [])

  // Agent integration failures (SWA-83): Rust records what the hook, MCP and
  // status-line writers did; a real error gets ONE bell entry. Re-added only
  // when the problem changes, so a read entry does not come back on every
  // pane spawn, and marked read once the problem is gone.
  useEffect(() => {
    const center = useNotificationCenterStore.getState
    let lastDetail: string | null = null
    const unsubscribe = useSetupStatusStore.subscribe((s, p) => {
      if (s.status === p.status || s.status === null) return
      const action = nextSetupBellAction(lastDetail, s.status, Date.now())
      lastDetail = action.lastDetail
      if (action.type === 'add') center().add(action.entry)
      else if (action.type === 'markRead') center().markTerminalRead(SETUP_ALERT_ID, ['backend'])
    })
    void useSetupStatusStore.getState().load()
    const cleanup = cleanupWhenResolved(onSetupChanged(() => { void useSetupStatusStore.getState().load() }), 'setup:changed')
    return () => {
      unsubscribe()
      cleanup()
    }
  }, [])

  // Wire MCP preview:open events to the per-terminal preview. Background
  // terminals update silently — the panel is only revealed when the event
  // belongs to the terminal the user is looking at.
  useEffect(() => {
    const unlisten = onPreviewOpen((e) => {
      openPreview(e.terminalId, e.url)
      const st = useAppStore.getState()
      const ws = st.workspaces.find((w) => w.id === st.activeWorkspaceId)
      const focused = ws ? focusedVisibleLeaf(ws)?.terminalId : undefined
      if (focused === e.terminalId) {
        useGitStore.getState().setMode('browser')
        // Creating a native webview can grab OS focus out from under the
        // pane — same landing-after-everyone defence the drag/menu paths use.
        deferReturnFocusToTerminal()
      }
    })
    return () => {
      void unlisten.then((fn) => fn())
    }
  }, [deferReturnFocusToTerminal])

  // Process priority: keep the panes' job limits in Rust in step with the
  // setting and the panes of opted-out workspaces. The selector returns a
  // JSON string so a workspace change that leaves the set alone neither
  // re-renders nor pushes.
  const priority = useBuildPriorityStore((s) => s.priority)
  const exemptKey = useAppStore((s) => JSON.stringify(exemptTerminalIds(s.workspaces)))
  useEffect(() => {
    setChildPriority(priority, JSON.parse(exemptKey) as string[]).catch((err) =>
      console.warn('[priority] settings:', err)
    )
  }, [priority, exemptKey])

  // Environment policy: Rust loads the last pushed policy from app data at
  // start (secure default without one), so a pane restored before this push
  // already uses the user's choice; Rust persists each push.
  const envPolicy = useEnvPolicyStore((s) => s.policy)
  useEffect(() => {
    setEnvPolicy(envPolicy).catch((err) => console.warn('[env] policy:', err))
  }, [envPolicy])

  // Agent policy (War Room execute): Rust starts restrictive, so an MCP call
  // before this push is refused rather than allowed.
  const agentPolicy = useAgentPolicyStore((s) => s.policy)
  useEffect(() => {
    setAgentPolicy(agentPolicy).catch((err) => console.warn('[agent] policy:', err))
  }, [agentPolicy])

  // Clipboard images (opt-in): keep the backend watcher in step with the
  // setting, and add each saved image to the gallery without taking the
  // viewer or the panel — the overlay (if enabled) is the only announcement.
  const clipboardImages = useMediaPrefStore((s) => s.prefs.clipboardImages)
  useEffect(() => {
    setClipboardMediaEnabled(clipboardImages).catch((err) => console.warn('[media] clipboard watcher:', err))
    // Off deletes the saved images and withdraws them from serving.
    if (!clipboardImages) useMediaStore.getState().dropClipboard()
  }, [clipboardImages])
  useEffect(() => {
    const unlisten = onClipboardMedia((e) => {
      // An event in flight while switching off names a withdrawn file.
      if (!useMediaPrefStore.getState().prefs.clipboardImages) return
      const kind = mediaKind(e.path)
      if (!kind) return
      // User-originated and already registered by the backend watcher.
      const item = { path: e.path, kind, terminalId: '', source: CLIPBOARD_SOURCE, shownAt: Date.now(), opened: true }
      useMediaStore.getState().add(item)
      useMediaStore.getState().announce(item, 'clipboard')
    })
    return () => {
      void unlisten.then((fn) => fn())
    }
  }, [])

  // Images an agent or its subagents Read/Wrote (Claude PostToolUse hook):
  // the screen often never shows them (collapsed tool lines, subagents).
  useEffect(() => {
    const unlisten = onMediaDetected((e) => noteHookMedia(e.terminalId, e.path, e.mtimeMs, e.size))
    return () => {
      void unlisten.then((fn) => fn())
    }
  }, [])

  // Wire native webview navigation/title/loading and denied-popup events into
  // the store — see lib/preview-registry.ts. Mount-once: the registry itself
  // is a module singleton, this just attaches its listeners for the app's life.
  useEffect(() => wirePreviewEvents(), [])

  // buzzkey update toast: start + every 24 h, only for an installed and
  // connected buzzkey (rules in lib/buzzkey-update.ts).
  // DisableCompanion (admin policy): no update checks at all, so the watch
  // waits for the policy instead of starting before it is known.
  useEffect(() => {
    let stop: (() => void) | undefined
    let cancelled = false
    void usePolicyStore
      .getState()
      .load()
      .then((policy) => {
        // Corp compiles the companion updater out: never start the watch.
        if (!cancelled && !policy.disableCompanion && editionFeatures(effectiveEdition(BUILD_EDITION, policy.edition)).companion)
          stop = useBuzzkeyUpdateStore.getState().startWatch()
      })
    return () => {
      cancelled = true
      stop?.()
    }
  }, [])

  // Claude Code hook edges (`swarmterm --hook` → POST /hook → `agent:hook`)
  // feed the pane's detector directly. Mount-once and routed by terminalId so
  // no per-pane component has to own a listener — the registry decides whether
  // the pane's detector is one that understands hooks (Claude Code only).
  useEffect(() => {
    const unlisten = onAgentHook((e) => noteAgentHook(e.terminalId, e.signal, e.choice))
    return () => void unlisten.then((fn) => fn())
  }, [])

  // Context-window usage (`swarmterm --statusline` → GET /status?ctx → `agent:context`)
  // lands in its own store, keyed by terminalId, so only the pane whose number
  // changed re-renders its chip. `pct: null` clears it — Rust publishes that on
  // every Forget, and the store makes a null-on-nothing a no-op.
  useEffect(() => {
    const unlisten = onAgentContext((e) => useContextUsageStore.getState().apply(e.terminalId, e.pct))
    return () => void unlisten.then((fn) => fn())
  }, [])

  useEffect(() => usePromptLibraryStore.getState().hydrate(), [])
  useRoutineScheduler()
  // SWA-110: queued subscription switches and the subagent count they wait on.
  useAccountSwitchScheduler()
  usePoolWaitRuntime()
  usePoolRotationRuntime()
  // SWA-113: account pool wrap-up notice near the limit.
  usePoolWrapupScheduler()

  // Account rate limits (`swarmterm --statusline` → GET /status?rl5 → `agent:usage`)
  // belong to the pane's account profile, so the pane is resolved to its
  // accountId once, here. Only Claude Code reports them.
  useEffect(() => {
    let mounted = true
    const unlisten = onAgentUsage(async (e) => {
      const leaf = eventLeaf(e.terminalId, 'claude-code', e.spawnId)
      if (!mounted || !leaf || !e.identity) return
      const key = accountUsageKey('claude-code', leaf.accountId)
      const matches = () => {
        const status = useAgentAccountsStore.getState().statuses[key]
        return status?.state === 'connected' && status.identity === e.identity
      }
      if (!matches()) {
        await refreshClaudeEventLogin(leaf.accountId)
        const live = eventLeaf(e.terminalId, 'claude-code', e.spawnId)
        if (!mounted || !live || live.accountId !== leaf.accountId || live.sessionId !== leaf.sessionId || !matches()) return
      }
      useAccountUsageStore.getState().apply('claude-code', leaf.accountId, {
        fiveHour: e.fiveHour, sevenDay: e.sevenDay, at: e.atMs, source: 'pane', identity: e.identity
      })
    })
    return () => {
      mounted = false
      void unlisten.then((fn) => fn())
    }
  }, [])

  // Codex writes `rate_limits` into its session log after each turn, so a
  // working → idle edge is the moment a re-read sees new numbers.
  useEffect(() => {
    return useAgentStateStore.subscribe((cur, prev) => {
      for (const [terminalId, pane] of Object.entries(cur.byId)) {
        if (pane.state !== 'idle' || prev.byId[terminalId]?.state !== 'working') continue
        const state = useAppStore.getState()
        const ws = selectWorkspaceByTerminalId(state, terminalId)
        const leaf = ws && collectLeaves(ws.layout).find((l) => l.terminalId === terminalId)
        if (leaf?.agentId === 'codex') void useAgentAccountsStore.getState().refreshStatus('codex', leaf.accountId)
      }
    })
  }, [])

  // Agent notifications — plus long-command notifications for plain panes
  // (OSC 133 shell marks) — subscribed outside the render path so per-tick agent-state churn never re-renders App.
  useEffect(() => {
    return startNotificationWatch({
      subscribeAgentStates: (listener) =>
        useAgentStateStore.subscribe((cur, prev) => listener(cur.byId, prev.byId)),
      getAgentStates: () => useAgentStateStore.getState().byId,
      subscribeCommands: (listener) =>
        useShellMarkStore.subscribe((cur, prev) => listener(cur.byId, prev.byId)),
      getCommandStates: () => useShellMarkStore.getState().byId,
      isPaneWatched: (id) =>
        document.hasFocus() && selectFocusedTerminalId(useAppStore.getState()) === id,
      isWindowFocused: () => document.hasFocus(),
      getAgentId: getTerminalAgentId,
      getPrefs: () => useNotificationPrefStore.getState().prefs,
      getPaneTitle: (id) => useTerminalTitleStore.getState().titles[id] ?? '',
      playChime,
      sendSystemNotification: (opts) => void sendSystemNotification(opts),
      record: (entry) => useNotificationCenterStore.getState().add(entry),
      announce: (entry) => {
        const turn = turnEventFor(entry, useTerminalTitleStore.getState().titles[entry.terminalId] ?? '')
        if (turn !== null) void voiceTurnEvent(turn).catch(() => {})
      },
      now: Date.now,
      setTimer: (fn, ms) => window.setTimeout(fn, ms),
      clearTimer: (h) => window.clearTimeout(h as number)
    })
  }, [])

  // Notification center, the two feeds that are not agent/command transitions:
  // a War Room delivery being held (released ⇒ the entry resolves itself), and
  // the user looking at a pane (focused pane + focused window ⇒ its entries
  // are read). Outside the render path like the watch above.
  useEffect(() => {
    const center = (): ReturnType<typeof useNotificationCenterStore.getState> =>
      useNotificationCenterStore.getState()
    const unsubHeld = useWarRoomStore.subscribe((cur, prev) => {
      if (cur.held === prev.held) return
      for (const [id, reason] of Object.entries(cur.held)) {
        if (prev.held[id] !== undefined) continue
        // The pane in front of the user already shows its in-pane hold pill.
        if (document.hasFocus() && selectFocusedTerminalId(useAppStore.getState()) === id) continue
        center().add({
          kind: 'hold',
          terminalId: id,
          title: `War Room message held (${HOLD_REASON_COPY[reason]})`,
          detail: useTerminalTitleStore.getState().titles[id] ?? '',
          at: Date.now()
        })
      }
      for (const id of Object.keys(prev.held)) {
        if (!(id in cur.held)) center().markTerminalRead(id, ['hold'])
      }
    })
    const markWatched = (): void => {
      if (!document.hasFocus()) return
      const id = selectFocusedTerminalId(useAppStore.getState())
      if (id !== undefined) center().markTerminalRead(id, ['attention', 'completion', 'command', 'exit'])
    }
    const unsubFocus = useAppStore.subscribe((cur, prev) => {
      if (selectFocusedTerminalId(cur) !== selectFocusedTerminalId(prev)) markWatched()
    })
    window.addEventListener('focus', markWatched)
    return () => {
      unsubHeld()
      unsubFocus()
      window.removeEventListener('focus', markWatched)
    }
  }, [])

  // Git panel self-refresh: an agent pane leaving `working` (or exiting) inside
  // the selected worktree, or a plain pane finishing a command (OSC 133),
  // re-fetches it in place. Same outside-the-render-path
  // subscription as the notification watch. The live registry cwd (OSC 7) is
  // preferred — `leaf.cwd` is only the spawn/picker value — and the watch
  // caches it for panes that have already been disposed.
  useEffect(() => {
    return startGitRefreshWatch({
      subscribeAgentStates: (listener) =>
        useAgentStateStore.subscribe((cur, prev) => listener(cur.byId, prev.byId)),
      subscribeCommands: (listener) =>
        useShellMarkStore.subscribe((cur, prev) => listener(cur.byId, prev.byId)),
      cwdOf: (id) => {
        const live = getTerminalCwd(id)
        if (live !== undefined) return live
        const ws = selectWorkspaceByTerminalId(useAppStore.getState(), id)
        if (ws === undefined) return undefined
        return collectLeaves(ws.layout).find((l) => l.terminalId === id)?.cwd ?? ws.cwd
      },
      getGit: () => {
        const g = useGitStore.getState()
        return {
          panelVisible: g.panelOpen && g.mode === 'git',
          worktrees: g.worktrees,
          selectedWorktreePath: g.selectedWorktreePath
        }
      },
      refreshSelected: () => useGitStore.getState().refreshSelected(),
      setTimer: (fn, ms) => window.setTimeout(fn, ms),
      clearTimer: (h) => window.clearTimeout(h as number)
    })
  }, [])

  // Mirror renderer agent state into Rust: the MCP War Room peer verbs
  // (`war_room.wait_peer` / `read_peer`) live server-side and Rust has no state
  // engine of its own, so every display-state change is reported down. Same
  // outside-the-render-path subscription as above. Fire-and-forget: a failed
  // IPC (browser dev without Tauri, report racing a kill) must never throw
  // into the store listener and take the other subscribers down with it.
  useEffect(() => {
    return startAgentStateMirror({
      subscribe: (listener) =>
        useAgentStateStore.subscribe((cur, prev) => listener(cur.byId, prev.byId)),
      getStates: () => useAgentStateStore.getState().byId,
      report: (id, display) => {
        void reportAgentState(id, display).catch(() => {})
      }
    })
  }, [])

  // Wire MCP worktree tool events to store actions: spawn opens a worker pane,
  // removed clears the binding and relocates the pane back to the workspace folder.
  useEffect(() => {
    const unSpawn = onWorktreeSpawn((e) => {
      useAppStore.getState().spawnWorktreePane({
        requesterTerminalId: e.requesterTerminalId,
        path: e.path,
        branch: e.branch,
        agentId: e.agent ?? undefined,
        prompt: e.prompt,
        launchModePrefs: useAgentPrefStore.getState().defaultLaunchModes
      })
    })
    const unRemoved = onWorktreeRemoved((e) => {
      useAppStore.getState().clearWorktreeBinding(e.path)
    })
    return () => {
      void unSpawn.then((f) => f())
      void unRemoved.then((f) => f())
    }
  }, [])

  // War Room: transcript/membership events feed the store; deliver events queue
  // nudges/prompts typed into idle panes by the delivery wiring.
  useEffect(() => {
    const stopDelivery = startWarRoomDelivery()
    const unEvent = onWarRoomEvent((e) => useWarRoomStore.getState().applyEvent(e))
    const unDeliver = onWarRoomDeliver((d) => useWarRoomStore.getState().enqueue(d))
    // Room list can change independent of membership (create/rename/delete);
    // keep it live so a room disappearing mid-session tears down its slice.
    const unRooms = onWarRoomRooms((rooms) => useWarRoomStore.getState().applyRooms(rooms))
    // Membership lives Rust-side and outlives renderer reloads (dev HMR,
    // crash-restore) — hydrate so the panel never shows an empty room while
    // the server still routes messages.
    void warRoomRooms()
      .then((list) => useWarRoomStore.getState().hydrateRooms(list))
      .catch(() => {}) // matches the existing hydration's error posture
    return () => {
      stopDelivery()
      void unEvent.then((f) => f())
      void unDeliver.then((f) => f())
      void unRooms.then((f) => f())
    }
  }, [])

  return (
    <div
      // translateY, not padding or a spacer: those would shrink the app's height,
      // and a height change reflows every xterm and resizes its pty — line-wrap
      // churn in a TUI every time the pointer grazes the top of the screen. A
      // transform slides the whole app down as one block; the bottom few rows go
      // off-screen for as long as the overlay is up, and nothing re-lays out.
      style={{
        transform: `translateY(${chromeOffset}px)`,
        transition: 'transform 150ms ease-out'
      }}
      className="flex h-screen w-screen flex-col overflow-hidden bg-background text-foreground"
    >
      <FileDropListener />
      <FileDialog />
      {identityDialogOpen && <Suspense fallback={null}><PaneIdentityDialog /></Suspense>}
      <BuzzkeyUpdateToast />
      <MediaOverlay />
      <TitleBar fullscreen={isFullscreen} />
      <SavedWorkspaceNotice />

      <div className="relative flex min-h-0 flex-1">
        <Navbar
          onNewWorkspace={openWelcome}
          settingsOpen={settingsOpen}
          onToggleSettings={() => {
            setSettingsTab('appearance')
            setSettingsOpen((open) => !open)
          }}
        />

        <main className="relative flex min-w-0 flex-1 flex-col">
          {/* Workspaces stay mounted and visible whether Settings is open or
              not — the Settings modal dims them behind its backdrop, and their
              terminals (and PTYs) survive a Settings detour. */}
          <div className="flex min-h-0 flex-1 flex-col">
            <WorkspaceTabs onNewWorkspace={openWelcome} />

            <div className="relative min-h-0 flex-1 bg-canvas">
              {/* Workspace(s) left, right panel (Preview/Git/War Room) when
                  toggled on. DndContext lives here, above both, so a pane
                  dragged out of the workspace can be dropped on the War Room
                  panel sitting beside it — see lib/war-room-drop.ts. */}
              <DndContext
                sensors={dndSensors}
                collisionDetection={collisionDetection}
                measuring={DND_MEASURING}
                onDragStart={(e) => handleDragStart(String(e.active.id))}
                onDragEnd={(e) => handleDragEnd(String(e.active.id), e.over ? String(e.over.id) : null)}
                onDragCancel={() => {
                  setDraggingLeafId(null)
                  restorePanelIfNoDrop()
                }}
              >
                <Group
                  key={rightPanelVisible ? 'split' : 'solo'}
                  orientation="horizontal"
                  className="h-full w-full"
                  defaultLayout={rightPanelVisible ? { 'app-workspace': 70, 'app-browser': 30 } : { 'app-workspace': 100 }}
                >
                  <Panel id="app-workspace" minSize="30%" className="relative h-full w-full overflow-hidden">
                    {workspaces.map((ws) => (
                      <div
                        key={ws.id}
                        className="absolute inset-0"
                        style={{ display: ws.id === activeWorkspaceId ? 'block' : 'none' }}
                      >
                        <Workspace workspace={ws} />
                      </div>
                    ))}
                  </Panel>

                  {rightPanelVisible && (
                    <>
                      <Separator
                        className="w-1 shrink-0 cursor-col-resize bg-canvas transition-colors hover:bg-ring data-[separator]:bg-canvas"
                      />
                      <Panel id="app-browser" minSize="20%" maxSize="50%" className="h-full w-full overflow-hidden">
                        <RightPanel />
                      </Panel>
                    </>
                  )}
                </Group>
                <RightPanelPeek />
                <DragOverlay modifiers={draggingLeaf ? [ghostModifier] : undefined}>
                  {draggingLeaf ? <PaneDragGhost leaf={draggingLeaf} /> : null}
                </DragOverlay>
              </DndContext>

              {showWelcome && (
                <div className="absolute inset-0 z-20 overflow-y-auto bg-canvas">
                  <Welcome />
                </div>
              )}
            </div>
          </div>

        </main>

        {/* Floating panes portal in here (Workspace.tsx), above both sidebars. */}
        <div id={FLOATING_LAYER_ID} className="pointer-events-none absolute inset-2 z-30 [&>*]:pointer-events-auto" />

        {settingsOpen && (
          <SettingsView
            key={settingsTab}
            onClose={() => setSettingsOpen(false)}
            initialCategory={settingsTab}
          />
        )}
        {wizardOpen && (
          <SetupWizard
            onOpenSettings={(tab) => {
              // Only offered on the last step: going to Settings ends it.
              void useSetupWizardStore.getState().finish('done')
              setSettingsTab(tab)
              setSettingsOpen(true)
            }}
          />
        )}
        <FolderPicker />
        <HandoffDialog />
        <PromptLibraryDialog />
        <RoutinesDialog />
      </div>
    </div>
  )
}
