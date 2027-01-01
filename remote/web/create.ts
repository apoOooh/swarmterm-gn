import { MAX_PANES, MAX_WORKSPACES, type Pane, type Response, type Workspace } from '../../src/remote/protocol'

export type CreateOp = 'session.create' | 'workspace.create'
export type CreateIntent = {
  op: CreateOp
  trigger: HTMLButtonElement
  workspaceId?: string
  fromChat?: boolean
}

export function labelFor(row: { name: string }, rows: { name: string }[]) {
  const duplicate = rows.some((other) => other !== row && row.name === other.name)
  return duplicate ? row.name + ' · ' + (rows.indexOf(row) + 1) : row.name
}

function visible(pane: Pane) {
  // Older PCs don't send pane numbers. Only an explicit null means parked.
  return pane.number !== null && !!pane.generation
}

export function sessionUnavailable(workspace: Workspace) {
  if (workspace.panes.length >= MAX_PANES) return 'This workspace has reached the pane limit.'
  if (!workspace.panes.some(visible)) return 'Open or unpark a pane on your PC to start a session here.'
}

// Pin the split to the current pane or a visible pane in the full workspace.
// Neither search results nor a later reorder can change the request.
export function sourceFor(op: CreateOp, workspace: Workspace, current?: string) {
  const anchor = op === 'session.create'
    ? workspace.panes.find((p) => workspace.id + '/' + p.id === current && visible(p)) ?? workspace.panes.find(visible)
    : undefined
  return {
    op,
    workspaceId: workspace.id,
    name: workspace.name,
    paneId: anchor?.id,
    generation: anchor?.generation,
  }
}

type Source = ReturnType<typeof sourceFor>

export function sourceChanged(source: Source, workspace?: Workspace) {
  if (!workspace || workspace.saved || workspace.name !== source.name) return true
  if (source.op === 'workspace.create') return false
  if (!source.paneId) return workspace.panes.some(visible)
  return !workspace.panes.some((p) =>
    p.id === source.paneId && p.generation === source.generation && visible(p))
}

export function unavailable(op: CreateOp, open: Workspace[], workspace?: Workspace) {
  if (!open.length) return 'Open or restore a workspace on your PC first.'
  if (op === 'workspace.create') {
    if (open.length >= MAX_WORKSPACES) return 'Close a workspace on your PC before creating another.'
  } else if (workspace) return sessionUnavailable(workspace)
}

// The watch can deliver the new inventory either side of the response. A
// concurrent split, a matching name or even a pre-existing id is not proof.
export function newDestination(
  source: Source, before: Workspace[], created: NonNullable<Response['created']>,
) {
  const existing = before.find((w) => w.id === created.workspaceId)
  return source.op === 'workspace.create'
    ? !existing
    : created.workspaceId === source.workspaceId && !existing?.panes.some((p) => p.id === created.paneId)
}
