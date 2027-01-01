import { useAppStore } from '@/store/app-store'
import { useAgentStateStore } from '@/store/agent-state-store'
import { usePendingSwitchStore } from '@/store/pending-switch-store'
import { useSubagentStore } from '@/store/subagent-store'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import { inspectSavedWorkspace } from '@/tauri/sessions'
import { isTerminalAgentAlive, terminalBackgroundWork } from '@/tauri/terminal'
import { isSending, typedJustNow } from '@/remote/delivery'
import { beforeSignIn } from './boot-panes'
import { findLeaf, type LeafNode } from './layout-tree'
import { buildResumeCommand } from './resume-command'
import { poolBackgroundWork } from './subagent-count'
import {
  getRemoteInput, getRemoteScreen, getTerminalAccountId, getTerminalAgentId, getTerminalDraftInfo,
  getTerminalGeneration, getTerminalSpawnId, getTerminalStatus, isTerminalMounted, paneHasPromptDraft, readScreenText
} from './terminal-registry'

const moving = new Set<string>()
export const moveWarning = 'Restart the CLI in your signed-in Windows desktop and resume this conversation on the same account. Unsaved CLI state and undetected background work may be lost.'

/** Recheck the exact selected generation, idle turn and field after IPC.
 * The native process host starts new PTYs on the interactive desktop.
 * Never type a prompt, choose a latest session or fall back to a shell. */
export async function moveToDesktop(pane: LeafNode, spawn: string, current: () => boolean) {
  const { terminalId: id, agentId, accountId, sessionId } = pane
  const app = useAppStore.getState
  const owner = app().workspaces.find(w => findLeaf(w.layout, pane.id)?.terminalId === id)
  const state = () => useAgentStateStore.getState().byId[id]
  const since = state()?.sinceMs
  const revision = () => useTerminalTypingStore.getState().inputRev[id]
  const input = revision()
  if (!owner || moving.has(id) || !sessionId || (agentId !== 'codex' && agentId !== 'claude-code') ||
      !buildResumeCommand(agentId, sessionId, pane.launchMode)) return false
  function safe() {
    const workspace = app().workspaces.find(w => w.id === owner?.id)
    const leaf = workspace && findLeaf(workspace.layout, pane.id)
    if (!leaf || workspace?.cwd !== owner?.cwd || leaf.terminalId !== id || leaf.cwd !== pane.cwd ||
        leaf.agentId !== agentId || leaf.accountId !== accountId || leaf.sessionId !== sessionId ||
        leaf.launchMode !== pane.launchMode || leaf.poolId !== pane.poolId || leaf.unverifiedSession ||
        leaf.desktopMoveFrom === spawn || !beforeSignIn(id, spawn) || getTerminalSpawnId(id) !== spawn ||
        getTerminalStatus(id).kind !== 'running' || getTerminalAgentId(id) !== agentId ||
        getTerminalAccountId(id) !== accountId || !isTerminalMounted(id) ||
        state()?.state !== 'idle' || state()?.sinceMs !== since || input !== revision() ||
        isSending(id) || typedJustNow(id) || paneHasPromptDraft(id) || getTerminalDraftInfo(id)?.composing !== false ||
        usePendingSwitchStore.getState().byId[id] || usePendingSwitchStore.getState().recovery[id]) return false
    const field = getRemoteInput(id)
    const screen = getRemoteScreen(id)
    return !!screen && !screen.held && !screen.menu && !screen.codeEntry && screen.requestedAt === undefined &&
      field?.input === 'message' && field.composer?.empty && !field.retry && !field.menu && !field.queue &&
      !field.list && !field.question && current()
  }
  moving.add(id)
  try {
    if (!safe()) return false
    const inspection = await inspectSavedWorkspace(owner.cwd, [{ agentId, accountId, sessionId, cwd: pane.cwd ?? owner.cwd }])
    const row = inspection.panes[0]
    if (!inspection.rootAvailable || !row?.directoryAvailable || !row.sessionAvailable ||
        row.accountAvailable === false || !safe() || !await isTerminalAgentAlive(id)) return false
    const commands = await terminalBackgroundWork(id, spawn)
    if (commands !== '' || !safe() || poolBackgroundWork({
      commands, generation: getTerminalGeneration(id), limited: false, now: Date.now(),
      agent: useSubagentStore.getState().byId[id], screen: readScreenText(id, true)
    })) return false
    app().resumePaneSession(owner.id, pane.id, sessionId, spawn)
    return true
  } catch {
    return false
  } finally {
    moving.delete(id)
  }
}
