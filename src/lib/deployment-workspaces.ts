import { invoke } from '@tauri-apps/api/core'
import type { DetachedPane } from '@/tauri/terminal-host'
import { autoOpenList, type SavedWorkspace } from './saved-workspaces'
import { savedLeaves } from './saved-workspace-restore'

const key = 'swarmterm-open-workspaces-v1'
type Open = { id: string; savedId?: string }
export function rememberOpen(storage: Storage, workspaces: Open[], activeId: string) {
  const ids = workspaces.flatMap(w => w.savedId ? [w.savedId] : [])
  const active = workspaces.find(w => w.id === activeId)?.savedId
  storage.setItem(key, JSON.stringify({ ids, active }))
}

export function readDeploymentTabs(storage: Storage): { ids: string[]; active?: string } | undefined {
  const raw = storage.getItem(key)
  const previous = raw === null ? undefined : JSON.parse(raw)
  if (raw !== null && (!Array.isArray(previous?.ids) || !previous.ids.every((id: unknown) => typeof id === 'string'))) {
    throw new Error('Unreadable deployment workspace list.')
  }
  return previous
}

export function deploymentPlan(storage: Storage, entries: SavedWorkspace[], detached: DetachedPane[]) {
  const previous = readDeploymentTabs(storage)
  const live = new Map(detached.map(p => [p.terminalId, p.spawnId]))
  const byId = new Map(entries.map(w => [w.id, w]))
  // Migration from builds without an open-tab list. Only actual surviving
  // terminal IDs identify workspaces. Names, titles and folders can all repeat.
  const ids: string[] = previous?.ids ?? entries.filter(w =>
    savedLeaves(w.layout).some(p => p.terminalId && live.has(p.terminalId))).map(w => w.id)
  const missing = ids.filter(id => !byId.has(id))
  const list = [...new Set([...ids, ...autoOpenList(entries).map(w => w.id)])]
    .flatMap(id => byId.get(id) ?? [])
  const expected = list.flatMap(w => savedLeaves(w.layout).flatMap(p => {
    const spawn = p.terminalId && live.get(p.terminalId)
    return p.terminalId && spawn ? [{ workspace: w.id, terminal: p.terminalId, spawn }] : []
  }))
  return { list, expected, missing, active: previous?.active }
}

export const deploymentRequest = () => invoke<string | null>('deployment_request')

export async function verifyDeployment(nonce: string, plan: ReturnType<typeof deploymentPlan>,
  opened: () => Map<string, Set<string>>, generation: (id: string) => string | undefined) {
  if (plan.missing.length) throw new Error('An open workspace was missing from saved workspaces.')
  const deadline = Date.now() + 60000
  while (true) {
    const current = opened()
    if (!plan.list.every(w => current.has(w.id)) ||
        !plan.expected.every(p => current.get(p.workspace)?.has(p.terminal))) {
      throw new Error('A workspace or pane did not reopen after deployment.')
    }
    if (plan.expected.every(p => generation(p.terminal) === p.spawn)) break
    if (Date.now() >= deadline) throw new Error('A surviving terminal did not reconnect after deployment.')
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  await invoke('deployment_restored', { nonce, workspaces: plan.list.length, panes: plan.expected.length })
}
