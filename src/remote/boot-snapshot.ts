import { invoke } from '@tauri-apps/api/core'
import { autoOpenList, type SavedNode, type SavedWorkspace } from '@/lib/saved-workspaces'

// Export references only. The native process independently validates the
// snapshot and supplies the executable and resume argument vector.
export function bootPanes(entries: SavedWorkspace[]) {
  return autoOpenList(entries).flatMap(w => {
    const rows: {
      workspaceId: string; workspaceName: string; name: string; terminalId: string
      cwd: string; agentId: string; accountId?: string; sessionId: string
    }[] = []
    function visit(n: SavedNode) {
      if (n.type === 'split') return n.children.forEach(visit)
      if (!n.terminalId || !n.sessionId || w.worktreeMode || n.worktreeBranch ||
          !['codex', 'claude-code'].includes(n.agentId)) return
      rows.push({ workspaceId: w.id, workspaceName: w.name, name: n.name || n.agentId,
        terminalId: n.terminalId, cwd: n.cwd, agentId: n.agentId, accountId: n.accountId,
        sessionId: n.sessionId })
    }
    visit(w.layout)
    return rows
  })
}

// A slower older write must never replace a newer snapshot.
let writes = Promise.resolve()
export function syncBoot(entries: SavedWorkspace[]) {
  if (!('__TAURI_INTERNALS__' in window)) return
  const panes = bootPanes(entries)
  writes = writes.then(() => invoke<void>('save_boot_panes', { panes }))
    .catch(() => { console.warn('Remote boot snapshot unavailable') })
}
