import type { RemoteTaskRow, RemoteTasks } from './protocol'

export type TaskScope = { workspaceId: string; paneId: string; generation?: string; branch?: string; direct?: boolean }
export type TaskAction = 'move' | 'urgent' | 'normal' | 'start' | 'cores' | 'abort' | 'cancel' | 'requeue'
export type TaskChange = { action: TaskAction; cores?: number | null; previous?: string; next?: string }
export type TaskControlRequest =
  | { kind: 'list' | 'summary'; scope?: TaskScope; cursor?: string; locate?: string }
  | { kind: 'detail' | 'command' | 'tail'; scope?: TaskScope; id: string; cursor?: string }
  | { kind: 'history'; offset: number }
  | { kind: 'retention'; days: number }
  | { kind: 'preview'; id: string; revision: string; change: TaskChange }
  | { kind: 'commit'; previewId: string; operationId: string; crossSession: boolean }
  | { kind: 'status'; operationId: string }

export type TaskItem = RemoteTaskRow & {
  id: string
  title?: string
  origin?: string
  branch?: string
  endedAt?: number
  cpuMs?: number
  waitMs?: number
  peakBytes?: number
  outcome?: string
  rank?: number
  hiddenBefore?: number
  mode?: 'auto' | 'manual' | 'fixed' | 'legacy'
  cores?: number
  threads?: number
  runLimitMinutes?: number
  target?: number
  minimum?: number
  maximum?: number
  reason?: string
  actions?: TaskAction[]
  restrictions?: Partial<Record<TaskAction, string>>
  previous?: string
  next?: string
}
export type TaskList = Omit<RemoteTasks, 'rows'> & {
  rows: TaskItem[]
  drives?: {drive:string; system:boolean; project:boolean; freeBytes?:number | null}[]
  retentionDays?: number
  canSetRetention?: boolean
  revision: string
  physicalCapacity?: number
  physicalAllocated?: number
  cursor?: string
  incomplete?: string
  agentCount?: number
  branches?: { branch: string; label: string; running: number; waiting: number }[]
  notice?: string
}
export type TaskControlResponse = {
  list?: TaskList
  detail?: { command?: string; access?: Partial<Record<'titles'|'origins'|'commands'|'logs'|'schedule'|'stop',boolean>>; row: TaskItem; outcome?: string; exitCode?: number; masked?: string; reveal?: boolean; output: string }
  command?: string
  tail?: { cursor: string; older?: string; generation: string; gap?: boolean; chunks: { text: string; stderr?: boolean; sequence: number }[]; ended?: boolean }
  preview?: { previewId?: string; impact: string[]; blocked?: string; crossSession?: boolean }
  status?: 'accepted' | 'applying' | 'applied' | 'blocked' | 'failed' | 'unknown'
  message?: string
}
