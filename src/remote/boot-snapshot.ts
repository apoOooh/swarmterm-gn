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
let provisional = false
let deferred: (() => void) | undefined

// An unconfirmed desktop may still be rolled back to the worker. Keep the
// last authorized snapshot intact until the native lease is acknowledged.
export function deferBootWrites() {
  provisional = true
  return () => {
    provisional = false
    const latest = deferred
    deferred = undefined
    latest?.()
  }
}
export function syncBoot(entries: SavedWorkspace[], onError: () => void) {
  if (!('__TAURI_INTERNALS__' in window)) return
  if (provisional) {
    deferred = () => syncBoot(entries, onError)
    return
  }
  const panes = bootPanes(entries)
  writes = writes.then(() => invoke<void>('save_boot_panes', { panes })).catch(onError)
}

export async function flushBoot() {
  for (;;) {
    const pending = writes
    await pending
    if (pending === writes) return
  }
}
