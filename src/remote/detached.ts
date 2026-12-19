import { samePath } from '@/lib/folder-picker'
import { savedLeaves } from '@/lib/saved-workspace-restore'
import { useSavedWorkspacesStore } from '@/store/saved-workspaces-store'
import { getDetachedPanes } from '@/tauri/terminal-host'

export type DetachedConflict = (sessionId: string, agentId: string, cwd: string) => boolean

// The saved session can lag a crash. Keep excluding its ID, but also block
// the host's actual agent/folder across profiles until reattachment. Missing
// host metadata cannot rule out a conflict and therefore matches any value.
export async function detachedConflicts(): Promise<DetachedConflict> {
  const panes = await getDetachedPanes()
  const terminals = new Set(panes.map((pane) => pane.terminalId))
  const sessions = new Set<string>()
  if (terminals.size) {
    for (const entry of useSavedWorkspacesStore.getState().entries) {
      for (const pane of savedLeaves(entry.layout)) {
        if (pane.terminalId && terminals.has(pane.terminalId) && pane.sessionId) sessions.add(pane.sessionId)
      }
    }
  }
  return (sessionId, agentId, cwd) =>
    sessions.has(sessionId) ||
    panes.some((pane) =>
      (!pane.meta?.agentId || pane.meta.agentId === agentId) &&
      (!pane.cwd?.trim() || !cwd?.trim() || samePath(pane.cwd, cwd)),
    )
}
