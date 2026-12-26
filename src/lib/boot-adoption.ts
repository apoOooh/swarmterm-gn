/**
 * Sessions the phone started before sign-in. No saved workspace knows them
 * yet; the terminal host keeps where each belongs in its `meta`. The desktop
 * turns them into ordinary saved panes before it opens anything, so they are
 * attached, kept and restored like all others.
 */
import type { DetachedPane } from '@/tauri/terminal-host'
import { savedPaneIds } from './host-reattach'
import { sanitizePaneName } from './pane-address'
import { autoOpenList, type SavedLeaf, type SavedWorkspace } from './saved-workspaces'
import { isValidSessionId } from './resume-command'
import { templateById } from './templates'

function leafOf({ terminalId, cwd, meta }: DetachedPane): SavedLeaf {
  const agentId = meta!.agentId!, { sessionId, name } = meta!.fresh!
  const named = sanitizePaneName(name)
  return {
    type: 'leaf', agentId, shellId: 'default', cwd, terminalId,
    // It was started in the first mode. Without its own choice a later
    // restart would use the desktop's default, which may be less careful.
    launchMode: templateById(agentId).launchModes?.[0]?.id,
    ...(meta!.accountId ? { accountId: meta!.accountId } : {}),
    ...(named ? { name: named } : {}),
    ...(sessionId && isValidSessionId(agentId, sessionId) ? { sessionId } : {}),
  }
}

/** `entries` with every fresh pane that none of them knows yet. */
export function adoptFreshPanes(entries: SavedWorkspace[], panes: DetachedPane[], now: number): SavedWorkspace[] {
  const known = new Set(savedPaneIds(entries))
  const list = [...entries]
  for (const pane of panes) {
    const fresh = pane.meta?.fresh
    if (!fresh || known.has(pane.terminalId) || !['codex', 'claude-code'].includes(pane.meta!.agentId ?? '')) continue
    known.add(pane.terminalId)
    const leaf = leafOf(pane)
    const at = list.findIndex(w => w.id === fresh.workspaceId)
    if (at >= 0) {
      const own = list[at]
      list[at] = { ...own, updatedAt: now, layout: { type: 'split', direction: 'horizontal', sizes: [50, 50], children: [own.layout, leaf] } }
    } else {
      const last = Math.max(-1, ...autoOpenList(list).map(w => w.autoOpen!))
      list.push({ id: fresh.workspaceId, name: fresh.workspaceName, cwd: pane.cwd, layout: leaf, worktreeMode: false, updatedAt: now, autoOpen: last + 1 })
    }
  }
  return list
}
