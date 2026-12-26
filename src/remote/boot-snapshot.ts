import { resolveLaunchMode } from '@/lib/agent-pref'
import { autoOpenList, type SavedNode, type SavedWorkspace } from '@/lib/saved-workspaces'
import { useAgentPrefStore } from '@/store/agent-pref-store'
import { saveBootPanes } from '@/tauri/remote-boot'

/** A name is only shown on the phone. Long ones must not fill the snapshot. */
const label = (name: string) => Array.from(name).slice(0, 80).join('')

// Export references only. The native process independently validates the
// snapshot and supplies the executable and resume argument vector. It also
// leaves out what it may not open, so nothing is dropped here unseen.
export function bootPanes(entries: SavedWorkspace[]) {
  const modes = useAgentPrefStore.getState().defaultLaunchModes
  return autoOpenList(entries).flatMap(w => {
    const rows: {
      workspaceId: string; workspaceName: string; name: string; terminalId: string
      cwd: string; agentId: string; accountId?: string; sessionId: string
      launchMode?: string
    }[] = []
    function visit(n: SavedNode) {
      if (n.type === 'split') return n.children.forEach(visit)
      if (!n.terminalId || !n.sessionId || w.worktreeMode || n.worktreeBranch ||
          !['codex', 'claude-code'].includes(n.agentId)) return
      // Preserve stale explicit IDs so native validation can refuse them.
      rows.push({ workspaceId: w.id, workspaceName: label(w.name), name: label(n.name || n.agentId),
        terminalId: n.terminalId, cwd: n.cwd, agentId: n.agentId, accountId: n.accountId,
        sessionId: n.sessionId,
        launchMode: n.launchMode ?? resolveLaunchMode(n.agentId, undefined, modes) })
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
let last: Parameters<typeof syncBoot> | undefined
export function syncBoot(entries: SavedWorkspace[], onError: () => void) {
  last = [entries, onError]
  if (!('__TAURI_INTERNALS__' in window)) return
  if (provisional) {
    deferred = () => syncBoot(entries, onError)
    return
  }
  const panes = bootPanes(entries)
  writes = writes.then(() => saveBootPanes(panes)).catch(onError)
}

// The list holds the mode a pane without its own choice would get. A stricter
// default must count for the next restart, not only after another change.
useAgentPrefStore.subscribe((now, before) => {
  if (now.defaultLaunchModes !== before.defaultLaunchModes) resyncBoot()
})

/** The native side refuses a snapshot without a paired phone. Pairing later
 * must not need another workspace change before the next reboot works. */
export function resyncBoot() {
  if (last) syncBoot(...last)
}

export async function flushBoot() {
  for (;;) {
    const pending = writes
    await pending
    if (pending === writes) return
  }
}
