export const RECENT_SCAN_INTERVAL_MS = 3000
export const RECENT_TTL_MS = 120000
export const MAX_RESUME_SEARCH = 160
export const ATTACHMENT_CHUNK_BYTES = 65536
export const ATTACHMENT_BYTES = 8 * 1024 * 1024
export const ATTACHMENT_COUNT = 4
export const ATTACHMENT_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'pdf', 'txt', 'md', 'csv', 'json', 'log'] as const
export type FileMatch = { path: string; directory: boolean }
export const MAX_PROMPT_LENGTH = 16000
export const MAX_WORKSPACE_NAME_LENGTH = 80
export const MAX_WORKSPACES = 32
/** Longer names, and ones that look like a key or an ID, get a placeholder. */
export const MAX_ALIAS_LENGTH = 48
export const MAX_PANES = 32
/** Explicitly inspect and apply the workspace's split account policy. */
export const WORKSPACE_ACCOUNT = 'workspace'
export const MEDIA_CHUNK_BYTES = 192 * 1024
export const MEDIA_SMALL_CHUNK_BYTES = 64 * 1024
export const MEDIA_THUMB_BYTES = 64 * 1024
export const MEDIA_IMAGE_BYTES = 16 * 1024 * 1024
export const MEDIA_VIDEO_BYTES = 64 * 1024 * 1024
export const MEDIA_PER_PANE = 12
export const MEDIA_VERSION = /^\d{1,20}:[1-9]\d{0,7}:[0-9a-f]{64}$/

export type MediaRef = {
  /** Issued with a transcript row, independently of the recent gallery. */
  inline?: true
  id: string
  name: string
  kind: 'image' | 'video'
  shownAt: number
  bytes?: number
  /** The PC sends previews of images and accepts a `length`. Older desktops omit it. */
  small?: true
}
export type MediaChunk = { mime: string; size: number; version: string; data: string }

export type NoticeCheck = { pc: string; kind: 'waiting' | 'admin' | 'account'; waits: string[] }
export const MAX_NOTICE_CHECK = 64

export type Request = {
  checks?: NoticeCheck
  change?: 'enable' | 'disable' | 'check' | 'tasks'
  permissions?: import('./task-access').TaskAccess
  revision?: string
  taskControl?: import('./task-control-protocol').TaskControlRequest
  /** Holds a password. Never log, store or repeat it (`admin.ts`). */
  admin?: import('./admin-text').AdminCommand
  id: string
  op:
    | 'notices.check'
    | 'settings.get' | 'settings.request' | 'settings.cancel'
    | 'tasks.get'
    | 'tasks.control'
    | 'admin.answer' | 'admin.deny' | 'admin.end'
    | 'account.switch'
    | 'account.cancel'
    | 'account.force'
    | 'account.refresh'
    | 'pool.join'
    | 'pool.leave'
    | 'pool.rotate'
    | 'pool.save'
    | 'pool.delete'
    | 'pool.unblock'
    | 'watch'
    | 'workspace.list'
    | 'workspace.create'
    | 'workspace.close'
    | 'workspace.rename'
    | 'workspace.restore'
    | 'pane.list'
    | 'pane.read'
    | 'media.read'
    | 'media.thumb'
    | 'file.search'
    | 'attachment.upload'
    | 'pane.create'
    | 'pane.close'
    | 'pane.resume'
    | 'pane.desktop'
    | 'session.list'
    | 'session.resume'
    | 'session.create'
    | 'session.split'
    | 'thread.get'
    | 'tool.get'
    | 'agent.status'
    | 'agent.tree'
    | 'prompt.send'
    | 'slash.send'
    | 'command.list'
    | 'menu.key'
    | 'queue.steer'
    | 'draft.send'
    | 'draft.clear'
    | 'question.open' | 'question.submit'
    | 'agent.answer'
    | 'agent.interrupt'
    | 'workspace.get'
    | 'pane.get'
    | 'session.get'
  workspaceId?: string
  forSplit?: boolean
  /** Presence requests the all-profile picker. Only opaque account and
   *  continuation handles issued by the PC are accepted. */
  resumeQuery?: ResumeQuery
  recentId?: string
  paneId?: string
  generation?: string
  action?: string
  /** pane.close must agree with the workspace consequence shown on the phone. */
  lastPane?: boolean
  slash?: string
  forms?: true
  formToken?: string
  answer?: QuestionAnswer
  confirmed?: boolean
  manual?: true
  /** The open menu and the exact screen a choice was made on. */
  menu?: string
  view?: string
  key?: MenuKey
  /** Opaque identity of the CLI queue, never the keyboard shortcut. */
  queue?: string
  /** The unsent text in the pane's message field, as advertised. */
  draft?: string
  /** Deliver without proof of the message field, as advertised. */
  anyway?: string
  text?: string
  agent?: string
  /** Opaque launch handle, or WORKSPACE_ACCOUNT on splits. Omission is legacy. */
  account?: string
  accountRevision?: string
  /** Opaque pool handle and the exact content the phone showed. */
  pool?: string
  poolRevision?: string
  /** Account handles in rotation order. */
  members?: string[]
  threshold?: number
  weeklyThreshold?: number
  whenExhausted?: RemotePool['whenExhausted']
  rotate?: PoolRotate
  branch?: string
  before?: string
  /** The opaque handle of one tool row, exactly as its page supplied it. */
  detail?: string
  name?: string
  size?: number
  data?: string
  handle?: string
  attachments?: string[]
  mediaId?: string
  offset?: number
  version?: string
  /** Bytes per media chunk. Omission is legacy and means MEDIA_CHUNK_BYTES. */
  length?: number
}
/** Every key a phone can press. The PC maps names to bytes. */
export const MENU_KEYS = ['up', 'down', 'left', 'right', 'enter', 'escape', 'tab', 'space', 'backspace', 'pageUp', 'pageDown'] as const
export type MenuKey = (typeof MENU_KEYS)[number]
export const MAX_MENU_TEXT = 200
// OAuth codes may include a state suffix. No spaces, terminal controls or line breaks.
export function validLoginCode(text: unknown): text is string {
  return typeof text === 'string' && text.length > 0 && text.length <= 2048 && !/[^!-~]/.test(text)
}
/** Keys that only move or close. All others need the exact current view. */
export const NAVIGATION: readonly MenuKey[] = ['up', 'down', 'tab', 'escape', 'pageUp', 'pageDown']
export type CliMenu = {
  pages?: true
  review?: true
  id: string
  view: string
  /** The highlighted entry needs a separate confirmation. */
  confirm?: true
  /** Something else has replaced the message field, maybe before the phone
   * connected. Only Up, Down and confirmed Enter or Esc. Unknown screens take confirmed Esc only. dialog: a menu, question or
   * form. request: an agent waits for an approval. other: an unknown screen. */
  held?: 'dialog' | 'request' | 'other'
}
/** Unsent text in the pane's message field. `own` came from the phone and
 * was interrupted before its Enter. `list`: numbered text that could also be
 * a list of the CLI. It can only be cleared. */
export type PaneDraft = { id: string; own?: true; list?: true }
/** A confirmed send can go to this pane without proof of its message field,
 * because the PC cannot read it or (`refused`) refused the last message.
 * `own`: the phone's text may be there already and only needs an Enter. */
/** pinned lets the phone request a preview bound to this exact offer. */
export type PaneAnyway = { id: string; pinned?: true; own?: true; refused?: true }
export type Delivery = 'unsent' | 'left' | 'unknown' | 'sent'
type DeliveryReply = Pick<Response, 'delivery' | 'error'> | string | undefined

// Only old peers lack a typed outcome. Never infer permission to retry
// from the wording when the sender supplied a more precise status.
function outcome(reply: DeliveryReply): Delivery | undefined {
  if (typeof reply === 'object' && reply.delivery !== undefined) return reply.delivery
  const error = typeof reply === 'string' ? reply : reply?.error
  if (/^Enter was not\b/.test(error ?? '')) return 'left'
  if (/^(?:Not sent|No text sent|Nothing changed)\b/.test(error ?? '')) return 'unsent'
}

export function notSent(reply: DeliveryReply) {
  const result = outcome(reply)
  return result === 'unsent' || result === 'left'
}
export function leftOnPc(reply: DeliveryReply) {
  return outcome(reply) === 'left'
}
export type CliModel = { name: string; effort?: string }
export type CliCommand = { command: string; hint: string; args?: string; aliases?: string[] }
/** What the installed CLI reported about itself for this folder and account. */
export type CliCatalog = {
  commands: CliCommand[]
  models: { value: string; name: string; efforts: string[] }[]
}
export type RemoteWindow = { pct: number; resetsAt?: number }
export type RemoteUsage = { at: number; fiveHour?: RemoteWindow; sevenDay?: RemoteWindow }
export const switchReasons = {
  'agent-working': 'Agent working', 'agent-blocked': 'Waiting for an answer',
  subagents: 'Subagents running', draft: 'Draft on PC', typing: 'Typing on PC',
  background: 'Background commands or helpers running', 'background-unknown': 'Checking background work',
  settling: 'Settling', hidden: 'Pane hidden on PC',
}
/** Why the pane cannot change its account now, or why the last try failed. */
export const switchProblems = {
  unverified: 'Swarmterm restarted and cannot tell yet which conversation is open here. Send a message in this chat, then choose the account.',
  'not-ready': 'The pane was not ready. Wait until the agent is idle and its input is empty, then try again.',
  conversation: 'The saved conversation does not match this pane and its folder.',
  'no-conversation': 'There is no saved conversation yet. Send a message in this chat, then try again.',
  changed: 'The conversation went on during the switch. Try again when the agent is idle.',
  conflict: 'The other account already has a different version of this conversation.',
  store: 'The saved conversations on the PC cannot be read safely.',
  login: 'The login of an account changed. Check the accounts on the PC.',
  profile: 'The account or pool changed. Open this list again.',
}
export type PoolRotate = 'switch' | 'skip' | 'pause' | 'resume' | 'cancel-wait'
/** An ordered list of accounts that a pane moves through. */
export type RemotePool = {
  id: string
  revision: string
  name: string
  members: {
    account: string
    state: 'available' | 'unknown' | 'unavailable'
    /** Epoch milliseconds when a used up account is free again. */
    until?: number
    /** A reported limit that the user can clear. */
    blocked?: true
  }[]
  threshold: number
  weeklyThreshold?: number
  whenExhausted: 'resume' | 'notify'
  /** Some accounts cannot be shown. The PC refuses to save it, but not to delete it. */
  partial?: true
}
export type LaunchPools = {
  pools: RemotePool[]
  /** Older desktops reject an extra field on pool.save, even on first creation. */
  separateThresholds?: true
  /** By account handle. Follows an account through renames and reconnects. */
  keys?: Record<string, string>
  /** Named profiles sharing the default folder are fixed-account only. */
  aliases?: string[]
  /** An administrator turned pools off. */
  locked?: true
  /** The first pool needs a confirmation of the terms risk. */
  risk?: true
}
/** What the pane's pool is doing, and what the PC would accept right now. */
export type PaneRotation = {
  status?: string
  detail?: string
  reason?: import('../lib/pool-rotation').RotationReason
  next?: string
  noNext?: string
  canSwitch?: true
  canSkip?: true
  paused?: true
  waiting?: true
}
export type PaneAccountState = {
  current: string
  revision: string
  pooled: boolean
  /** Absent on older desktops, or when the pool is unavailable. */
  pool?: string
  rotation?: PaneRotation
  recovery?: 'restarting' | 'copying' | 'resuming' | 'attention'
  canSwitch: boolean
  failed?: boolean
  /** Older desktops omit it, newer ones can send a reason this phone does not know. */
  problem?: keyof typeof switchProblems
  pending?: { target?: string; hold?: keyof typeof switchReasons; canForce?: true }
}
export type LaunchAgent = {
  agent: 'codex' | 'claude-code'
  /** The first choice is always this agent's actual default profile. */
  accounts: { id: string; name: string; usage?: RemoteUsage }[]
  usageAvailable?: boolean
  /** Claude Code only. Older desktops omit it. */
  pools?: LaunchPools
}
/** Current, complete question in the watched pane. IDs are local to this view. */
export type QuestionForm = {
  token: string
  mode: 'opener' | 'single' | 'multiple' | 'text' | 'review'
  question: string
  options: { id: string; label: string; description?: string; checked?: boolean }[]
  page?: number
  total?: number
  all?: boolean
  other?: boolean
  answerArea?: { columns: number; rows: number }
  notes?: boolean
}
export type QuestionAnswer = { ids: string[]; text?: string }

export type Pane = {
  /** Navigation only. Never accepted as a command handle. */
  notice?: string
  questionForm?: QuestionForm
  agentTree?: true
  agentRevision?: number
  id: string
  /** One-based desktop position, null for a parked pane. Saved and legacy inventories omit it. */
  number?: number | null
  name: string
  agent: string
  status: string
  generation?: string
  action?: string
  /** Opaque capability for this idle or working interval. Absent on older desktops. */
  slash?: string
  /** Current idle interval eligible for confirmed in-place resume. */
  resumeHere?: string
  beforeSignIn?: true
  /** Something other than the message field has the pane. */
  menu?: CliMenu
  cliQueue?: { id: string; count?: number; steer?: true }
  draft?: PaneDraft
  anyway?: PaneAnyway
  /** Why the status is unknown. Older desktops omit it. */
  phase?: 'starting' | 'exited'
  /** Only when known. Older desktops omit it. */
  model?: CliModel
  account?: PaneAccountState
  files?: true
  history: boolean
  historyPreview?: boolean
  /** While blocked, Send can use the chat, answer a text field or wait for one.
   * With an unknown status, message means the empty field is on screen. */
  input?: 'message' | 'answer' | 'wait'
  question?: string
  /** Current positive Claude hook count for this pane and session, when known. */
  subagents?: number
  media?: MediaRef[]
}
export type Workspace = {
  id: string
  name: string
  saved: boolean
  panes: Pane[]
  /** Opaque handle for this saved snapshot. Older inventories omit it. */
  generation?: string
}
/** One piece of a tool's input or result. Always inert text, whatever its kind. */
export type ToolBlock = {
  kind: 'command' | 'output' | 'code' | 'diff' | 'json' | 'field' | 'note'
  label?: string
  text: string
  /** Characters the PC left out. */
  omitted?: number
}
export type ToolDetail = {
  name?: string
  /** Absent when the PC could not identify the call of a result. */
  input?: ToolBlock[]
  /** Pending: nothing recorded yet. Missing: not found within the PC's search limit. */
  state: 'ok' | 'error' | 'pending' | 'missing'
  result: ToolBlock[]
  truncated?: boolean
}
/**
 * Metadata for tool rows only. A request does not establish that an agent started.
 * Older desktops send neither a summary nor a detail handle.
 */
export type Activity =
  | { kind: 'tool'; action: 'call' | 'result' | 'error'; name?: string; summary?: string; detail?: string }
  | {
      kind: 'subagent'
      action: 'spawn' | 'followup' | 'update'
      state: 'requested' | 'started' | 'waiting' | 'completed' | 'failed' | 'stopped'
      name?: string
    }
export type Message = {
  role: 'assistant' | 'user' | 'tool'
  text: string
  /** One embedded Codex image accompanied only by its numbered placeholder. */
  codexImage?: true
  /** A consumed, single-use upload handle bound to this live watch row. */
  imageReceipt?: string
  at?: string
  key: string
  media?: { start: number; end: number; id: string; item?: MediaRef }[]
  activity?: Activity
}
export type Page = { messages: Message[]; older?: string; truncated: boolean; found: boolean; /** Not written yet, rather than unavailable. */ absent?: boolean }
export type ResumeQuery = { agent?: string; account?: string; search?: string; cursor?: string; refresh?: true }
export type ResumeProgress = {
  cursor?: string
  scanned: number
  skipped: number
  complete: boolean
  /** Time left on the PC for the current handles, independent of phone clock skew. */
  remainingMs?: number
}
export type Recent = {
  id: string
  name: string
  agent: string
  updatedAtMs: number
  /** Verified owner or the only independent copy. */
  account?: string
  /** Launch handles with a verified copy, including shared stores. */
  accounts?: string[]
  shared?: boolean
  transferable?: boolean
  open?: { workspaceId: string; paneId: string; generation: string }
  unavailable?: string
}
export type AgentNode = {
  id: string
  parent?: string
  title: string
  role?: string
  model?: string
  effort?: string
  /** Unix milliseconds. */
  startedAt?: number
  endedAt?: number
  state: 'running' | 'idle' | 'completed' | 'failed' | 'unknown'
}
export type AgentTree = { agents: AgentNode[]; page?: Page; partial?: boolean }

export type RemoteTaskRow = {
  ticket: number
  kind: 'build' | 'test'
  state: 'running' | 'waiting'
  urgent: boolean
  elapsedMs: number
  cpus: number
  privateBytes?: number
  privateAgeMs?: number
}

export type RemoteTasks = {
  sampledAtMs: number
  cpuPercent?: number
  physicalTotalBytes?: number
  physicalAvailableBytes?: number
  capacity?: number
  allocated: number
  running: number
  waiting: number
  truncated: boolean
  uninitialized?: boolean
  rows: RemoteTaskRow[]
}

export type Response = {
  /** Presence advertises authenticated checks for displayed notifications. */
  adminWait?: string
  noticesRevision?: number
  alertAccounts?: { id: string; name: string; agent: string; usage?: RemoteUsage }[]
  settled?: NoticeCheck
  desktopVersion?: string
  splitResumeAvailable?: boolean
  resumeCatalogAvailable?: boolean
  settingsAvailable?: boolean
  settings?: {
    revision: string
    permissions: import('./task-access').TaskAccess
    boot?: Pick<import('../tauri/remote-boot').BootStatus, 'installed' | 'enabled' | 'running' | 'ready'>
    busy: boolean
    pending?: Request['change']
    result?: string
  }
  taskControlAvailable?: boolean
  taskControl?: import('./task-control-protocol').TaskControlResponse
  tasks?: RemoteTasks
  /** Older desktops, and those with admin requests off, omit it. */
  admin?: import('./admin-text').RemoteAdmin
  tasksAvailable?: boolean
  delivery?: Delivery
  agents?: AgentNode[]
  partial?: boolean
  id: string
  error?: string
  /** The PC accepted no input. Only this explicit response allows the phone to hold the text. */
  waitingForInput?: boolean
  queued?: true
  queuedId?: string
  workspaces?: Workspace[]
  launch?: LaunchAgent[]
  created?: { workspaceId: string; paneId: string }
  recent?: Recent[]
  resumeProgress?: ResumeProgress
  page?: Page
  tool?: ToolDetail
  matches?: FileMatch[]
  /** Absent with `loading` while the CLI is being asked. Null if it could not answer. */
  catalog?: CliCatalog | null
  loading?: boolean
  menu?: CliMenu
  handle?: string
  chunk?: MediaChunk
  thumb?: { mime: string; data: string }
  manualView?: string
  codeEntry?: true
  output?: string
  scrollback?: string
  olderOutput?: number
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

/** Both transcript reads. They never take the phone's action lock. */
export type ThreadRead = { op: 'thread.get'; before?: string } | { op: 'tool.get'; detail: string }

export type PaneCommand =
  | { op: 'pane.desktop'; confirmed: true }
  | { op: 'agent.tree'; branch?: string; before?: string }
  | { op: 'pane.read'; offset: number }
  | { op: 'pane.read'; manual: true }
  | { op: 'account.force'; agent: string; account: string; accountRevision: string; confirmed?: true }
  | { op: 'account.switch' | 'account.cancel'; agent: string; account: string; accountRevision: string }
  | { op: 'pool.join'; agent: string; pool: string; poolRevision: string; accountRevision: string }
  | { op: 'pool.leave'; agent: string; accountRevision: string }
  | { op: 'pool.rotate'; agent: string; rotate: PoolRotate; account?: string; accountRevision: string }
  | { op: 'question.open'; agent: string; formToken: string }
  | { op: 'question.submit'; agent: string; formToken: string; confirmed: true; answer: QuestionAnswer }
  | { op: 'agent.answer'; text: string }
  | { op: 'prompt.send'; text: string; attachments?: string[]; anyway?: string; confirmed?: true }
  | { op: 'file.search'; text: string }
  | { op: 'attachment.upload'; name: string; size: number; data: string; offset: number; handle?: string }
  | { op: 'slash.send'; text: string; agent: string; slash: string; confirmed?: true }
  | { op: 'command.list'; agent: string }
  | { op: 'menu.key'; agent: string; menu: string; view: string; key?: MenuKey; text?: string; confirmed?: true }
  | { op: 'queue.steer'; queue: string }
  | { op: 'draft.send' | 'draft.clear'; draft: string; confirmed?: true }
  | { op: 'draft.send'; anyway: string }
  | { op: 'agent.interrupt' | 'pane.close' | 'session.resume' }
  | ThreadRead
  | { op: 'watch'; text: 'chat' | 'live'; forms?: true }
  | { op: 'session.create' | 'pane.create'; agent: string; account?: string }

export function paneRequest(workspaceId: string, pane: Pane, command: PaneCommand) {
  return { ...command, ...paneTarget(workspaceId, pane) } satisfies Omit<Request, 'id'>
}

export type PoolCommand =
  | { op: 'pool.save'; pool?: string; poolRevision?: string; name: string; members: string[]; threshold: number
      weeklyThreshold?: number; whenExhausted: RemotePool['whenExhausted']; confirmed?: true }
  | { op: 'pool.delete'; pool: string; poolRevision: string }
  | { op: 'pool.unblock'; pool: string; poolRevision: string; account: string }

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

export function recentToolRequest(workspaceId: string, recentId: string, detail: string) {
  return { op: 'tool.get', workspaceId, recentId, detail } satisfies Omit<Request, 'id'>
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
