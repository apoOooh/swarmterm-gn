import type { Workspace } from './protocol'

// A workspace close applies to every pane, including parked panes and
// search results hidden on the phone. Ignore media and transient labels.
export function workspaceGeneration({ id, name, panes }: Workspace) {
  return JSON.stringify([id, name, panes.map((p) => [p.id, p.generation, p.action])])
}
