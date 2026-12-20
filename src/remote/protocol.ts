export const RECENT_SCAN_INTERVAL_MS = 3000
export const RECENT_TTL_MS = 120000
export const MAX_PROMPT_LENGTH = 16000
export const MAX_WORKSPACE_NAME_LENGTH = 80
export const MAX_WORKSPACES = 32
export const MAX_PANES = 32
/** Explicitly inspect and apply the workspace's split account policy. */
export const WORKSPACE_ACCOUNT = 'workspace'
export const MAX_PAGE_MESSAGES = 60
export const MAX_PAGE_CHARS = 128000
export const MEDIA_CHUNK_BYTES = 192 * 1024
export const MEDIA_IMAGE_BYTES = 16 * 1024 * 1024
export const MEDIA_VIDEO_BYTES = 64 * 1024 * 1024
export const MEDIA_PER_PANE = 12
export const MEDIA_VERSION = /^\d{1,20}:[1-9]\d{0,7}:[0-9a-f]{64}$/

export type MediaRef = {
  id: string
  name: string
  kind: 'image' | 'video'
  shownAt: number
  bytes?: number
}
export type MediaChunk = { mime: string; size: number; version: string; data: string }

export type Request = {
  id: string
  op:
    | 'watch'
    | 'workspace.list'
    | 'workspace.create'
    | 'workspace.close'
    | 'workspace.rename'
    | 'workspace.restore'
    | 'pane.list'
    | 'pane.read'
    | 'media.read'
    | 'pane.create'
    | 'pane.close'
    | 'session.list'
    | 'session.resume'
    | 'session.create'
    | 'thread.get'
    | 'agent.status'
    | 'prompt.send'
    | 'agent.answer'
    | 'agent.interrupt'
    | 'workspace.get'
    | 'pane.get'
    | 'session.get'
  workspaceId?: string
  recentId?: string
  paneId?: string
  generation?: string
  action?: string
  text?: string
  agent?: string
  /** Opaque launch handle, or WORKSPACE_ACCOUNT on splits. Omission is legacy. */
  account?: string
  before?: string
  mediaId?: string
  offset?: number
  version?: string
}
export type LaunchAgent = {
  agent: 'codex' | 'claude-code'
  /** The first choice is always this agent's actual default profile. */
  accounts: { id: string; name: string }[]
}
export type Pane = {
  id: string
  /** One-based desktop position, null for a parked pane. Saved and legacy inventories omit it. */
  number?: number | null
  name: string
  agent: string
  status: string
  generation?: string
  action?: string
  history: boolean
  question?: string
  /** Current positive Claude hook count for this pane and session, when known. */
  subagents?: number
  media?: MediaRef[]
}
export type Workspace = { id: string; name: string; saved: boolean; panes: Pane[] }
/** Metadata for tool rows only. A request does not establish that an agent started. */
export type Activity =
  | { kind: 'tool'; action: 'call' | 'result' | 'error'; name?: string }
  | {
      kind: 'subagent'
      action: 'spawn' | 'followup' | 'update'
      state: 'requested' | 'started' | 'waiting' | 'completed' | 'failed' | 'stopped'
      name?: string
    }
export type Message = {
  role: 'assistant' | 'user' | 'tool'
  text: string
  at?: string
  key: string
  activity?: Activity
}
export type Page = { messages: Message[]; older?: string; truncated: boolean; found: boolean }
export type Recent = { id: string; name: string; agent: string; updatedAtMs: number }
export type Response = {
  id: string
  error?: string
  workspaces?: Workspace[]
  launch?: LaunchAgent[]
  created?: { workspaceId: string; paneId: string }
  recent?: Recent[]
  page?: Page
  chunk?: MediaChunk
  output?: string
  event?: string
  target?: string
  generation?: string
  note?: string
}
// The transport assigns the request ID. Never spread a workspace or pane
// into the wire payload: only its target fields belong in a command.
export function paneTarget(workspaceId: string | undefined, pane: Pane | undefined) {
  return { workspaceId, paneId: pane?.id, generation: pane?.generation, action: pane?.action }
}

export type PaneCommand =
  | { op: 'agent.answer' | 'prompt.send'; text: string }
  | { op: 'agent.interrupt' | 'pane.close' | 'session.resume' }
  | { op: 'thread.get'; before?: string }
  | { op: 'watch'; text: 'chat' | 'live' }
  | { op: 'session.create' | 'pane.create'; agent: string; account?: string }

export function paneRequest(workspaceId: string, pane: Pane, command: PaneCommand) {
  return { ...command, ...paneTarget(workspaceId, pane) } satisfies Omit<Request, 'id'>
}

export function recentListRequest(workspaceId: string) {
  return { op: 'session.list', workspaceId } satisfies Omit<Request, 'id'>
}

export function recentRequest(
  op: 'thread.get' | 'session.resume',
  workspaceId: string,
  recentId: string,
  before?: string,
) {
  return { op, workspaceId, recentId, before } satisfies Omit<Request, 'id'>
}

export function validWorkspaceName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_WORKSPACE_NAME_LENGTH && !!value.trim() &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}/\\]/u.test(value) && !/^\s*[a-z]:/i.test(value)
}

export function supported(agent?: string): agent is LaunchAgent['agent'] {
  return agent === 'claude-code' || agent === 'codex'
}
export function fail(): never {
  throw new Error('Unavailable or stale target')
}

export async function digest(text: string) {
  const bits = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, '0')).join('')
}

// Bound the encoded page even for long pasted logs. Use content + occurrence
// keys so polling a growing tail never duplicates the most recent response.
export async function paginate(
  thread: { messages: Omit<Message, 'key'>[]; found: boolean; truncated: boolean },
  before?: string,
): Promise<Page> {
  const seen = new Map<string, number>()
  const rows = thread.messages.map((m) => {
    const value = JSON.stringify(m)
    const index = seen.get(value) ?? 0
    seen.set(value, index + 1)
    return { m, value, index }
  })
  const key = (row: (typeof rows)[number]) => digest(row.index + ':' + row.value)
  let end = rows.length
  if (before) {
    while (end > 0 && (await key(rows[end - 1])) !== before) end--
    if (!end) fail()
    end--
  }
  let size = 0
  const messages: Message[] = []
  for (let i = end - 1; i >= 0 && messages.length < MAX_PAGE_MESSAGES; i--) {
    size += rows[i].value.length
    if (size > MAX_PAGE_CHARS && messages.length) break
    messages.unshift({ ...rows[i].m, key: await key(rows[i]) })
  }
  return {
    found: thread.found,
    truncated: thread.truncated,
    messages,
    older: end > messages.length ? messages[0]?.key : undefined,
  }
}
