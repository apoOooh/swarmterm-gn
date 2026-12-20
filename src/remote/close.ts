import type { Pane, Workspace } from './protocol'

type WorkspaceTarget = Pick<Workspace, 'id' | 'name'> & {
  panes: Pick<Pane, 'id' | 'generation' | 'action'>[]
}

// A workspace close applies to every pane, including parked panes and
// search results hidden on the phone. Ignore media and transient labels.
export function workspaceGeneration({ id, name, panes }: WorkspaceTarget) {
  return JSON.stringify([id, name, panes.map((p) => [p.id, p.generation, p.action])])
}
