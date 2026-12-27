import { invoke } from '@tauri-apps/api/core'
import type { RemoteTasks, RemoteTaskRow } from './protocol'
import type {
  TaskAction,
  TaskControlRequest as Request,
  TaskControlResponse as Reply,
  TaskItem,
  TaskList,
  TaskScope,
} from './task-control-protocol'
import { taskOwnerAt } from './task-binding'
import { access } from './task-access'

type Pane = TaskScope & {
  projectDrive?: string
  terminal: string
  spawn?: string | null
  session?: string | null
  agent?: string | null
  account?: string | null
}
type NativeRow = RemoteTaskRow & {
  key: string
  queuedMs: number
  mode: TaskItem['mode']
  title?: string
  minimum: number
  target?: number
  cores: number
  threads?: number
  runLimitMinutes?: number
  restart: boolean
  pending: boolean
  reason?: string
}
type Snapshot = Omit<RemoteTasks, 'rows'> & {
  drives?: TaskList['drives']
  rows: NativeRow[]
  physicalCapacity?: number
  shared: number
  solo: number
  owners?: Record<string, [string, string, (number | null)?]>
}
type Job = {
  key: string
  row: TaskItem
  candidate?: string
  owner?: string
  recorded?: string
  path?: string[]
  ended?: number
}
type Intent = {
  key: string
  action: string
  value?: number
  expected: string
  until: number
  cross: boolean
  changes: { id: string; cores: number }[]
  position?: number
}
type Operation = { intent: Intent; reply: Reply }
type Preview = {
  running: [string, number, number | null][]
  waiting: [string, boolean][]
  blocked?: string
  revision: string
  changes: Intent['changes']
  warnings: string[]
  position?: number
}
type Detail = {
  more: boolean
  command?: string
  state: string
  chunks: { seq: number; text: string; stderr: boolean }[]
  gap: boolean
  exit?: number
}
const token = () => crypto.randomUUID() as string
const now = () => performance.now()
const native = <T>(request: object) => invoke<T>('remote_task_control', { request })
const identity = (p: Pane) => JSON.stringify([p.terminal, p.spawn, p.session, p.agent, p.account])
const denied = { message: 'Task unavailable. Refresh Tasks and check permissions on the PC.' }
const unknown: Reply = {
  status: 'unknown',
  message: 'Result unconfirmed. Check the latest reading before making another change.',
}
const reasons: Record<string, string> = {
  starting: 'Starting',
  queue: 'Waiting for earlier tasks',
  cores: 'Waiting for available cores',
  pcores: 'Waiting for performance cores',
  recovery: 'Recovering CPU reservations',
}
function context() {
  return {
    access,
    jobs: new Map<string, Job>(),
    archived: new Map<string, Job>(),
    live: [] as Job[],
    serial: 0,
    revision: '',
    signature: '',
    previews: new Map<string, Intent>(),
    operations: new Map<string, Operation>(),
    sample: undefined as Snapshot | undefined,
    until: 0,
    pending: undefined as Promise<void> | undefined,
  }
}
let peer = context()
export function clearControls() {
  peer = context()
}
type Peer = ReturnType<typeof context>
function actions(r: NativeRow, safe: boolean) {
  const a: TaskAction[] = []
  if (!safe || r.pending || r.mode === 'legacy') return a
  if (access.schedule) {
    if (r.state === 'waiting') a.push('move', r.urgent ? 'normal' : 'urgent', 'start')
    if (r.mode !== 'fixed') a.push('cores')
    if (access.stop && r.restart && r.state === 'running') a.push('requeue')
  }
  if (access.stop) a.push(r.state === 'running' ? 'abort' : 'cancel')
  return a
}
async function refresh(c: Peer, panes: () => Pane[]) {
  if (c.pending) return c.pending
  if (c.sample && c.until > now()) return
  const before = panes()
  const projects = [...new Set(before.flatMap(p => p.projectDrive ? [p.projectDrive] : []))]
  c.pending = native<Snapshot>({ op: 'list', projects, titles: access.titles, origins: access.origins })
    .then((s) => {
      if (c !== peer || c.access !== access) throw Error()
      const previous = new Map(c.live.map((j) => [j.key, j]))
      const running = s.rows.filter((r) => r.state === 'running')
      const reserved = running.reduce((n, r) => n + (r.mode === 'fixed' ? r.cores : r.minimum), 0)
      const safe = !s.truncated && !s.rows.some((r) => r.mode === 'legacy')
      let rank = 0
      const bands = [[] as TaskItem[], [] as TaskItem[]]
      c.live = s.rows.map((r) => {
        const old = previous.get(r.key)
        const id = old?.row.id ?? token()
        const pair = s.owners?.[r.key]
        const pane = pair && before.find((p) => p.spawn && p.terminal === pair[0] && p.spawn === pair[1])
        const submitted = pair?.[2] ?? undefined
        const recorded = pair && taskOwnerAt([pair[0], pair[1]], r.queuedMs, submitted)
        const candidate =
          pane?.session && ((submitted === undefined && !recorded) || recorded === identity(pane))
            ? identity(pane)
            : undefined
        const owner = recorded === candidate ? candidate : undefined
        const waiting = r.state === 'waiting'
        const maximum = Math.min(
          (s.rows.length === 1 ? s.solo : s.shared) ?? 0,
          (s.physicalCapacity ?? 0) - reserved + (waiting ? 0 : r.minimum),
        )
        const row: TaskItem = {
          id,
          ticket: old?.row.ticket ?? ++c.serial,
          state: r.state,
          kind: r.kind,
          urgent: r.urgent,
          elapsedMs: r.elapsedMs,
          cpus: r.cpus,
          privateAgeMs: r.privateAgeMs,
          privateBytes: r.privateBytes,
          mode: r.mode,
          cores: r.cores,
          threads: r.threads,
          runLimitMinutes: r.runLimitMinutes,
          target: r.target ?? undefined,
          minimum: r.minimum,
          maximum: Math.max(0, maximum),
          actions: actions(r, safe),
          title: access.titles && typeof r.title === 'string' ? r.title : undefined,
          origin: access.origins
            ? owner
              ? pane?.agent === 'claude-code'
                ? 'Claude Code'
                : 'Session'
              : 'Unknown origin'
            : undefined,
          reason: r.pending
            ? 'Applying change'
            : r.reason === 'starting'
              ? 'Starting'
              : waiting
                ? (reasons[r.reason ?? ''] ?? 'Waiting for admission')
                : undefined,
        }
        if (waiting) {
          row.rank = ++rank
          const band = bands[Number(r.urgent)]
          const prev = band.at(-1)
          if (prev) {
            prev.next = id
            row.previous = prev.id
          }
          band.push(row)
        }
        const job = {
          key: r.key,
          row,
          owner,
          recorded,
          candidate,
          path: owner && owner === old?.owner ? old?.path : undefined,
        }
        c.jobs.set(id, job)
        previous.delete(r.key)
        return job
      })
      for (const job of previous.values()) {
        job.ended = now()
        job.row.actions = []
      }
      for (const [id, j] of c.jobs)
        if (j.ended && (now() - j.ended > 900000 || c.jobs.size > 1200)) c.jobs.delete(id)
      const signature = JSON.stringify(
        c.live.map(({ row: r }) => [r.id, r.state, r.urgent, r.cores, r.target, r.maximum, r.actions]),
      )
      if (signature !== c.signature) {
        c.signature = signature
        c.revision = token()
      }
      c.sample = s
      c.until = now() + 650
    })
    .finally(() => {
      c.pending = undefined
    })
  return c.pending
}

function current(scope: TaskScope, panes: () => Pane[]) {
  return panes().find(
    (p) =>
      p.spawn &&
      p.session &&
      p.generation &&
      p.generation === scope.generation &&
      p.workspaceId === scope.workspaceId &&
      p.paneId === scope.paneId,
  )
}
function matches(job: Job, scope?: TaskScope, pane?: Pane) {
  if (!scope) return true
  if (!pane || !access.origins || job.owner !== identity(pane)) return false
  if (scope.direct) return !!job.path && job.path.at(-1) === scope.branch
  return !scope.branch || !!job.path?.includes(scope.branch)
}
async function list(
  c: Peer,
  q: Extract<Request, { kind: 'summary' | 'list' }>,
  panes: () => Pane[],
): Promise<Reply> {
  const { scope } = q
  const pane = scope && current(scope, panes)
  const s = c.sample!
  const root = scope ? c.live.filter((j) => pane && j.candidate === identity(pane)) : c.live
  if (scope && pane && access.origins && root.length) {
    const paths = await native<Record<string, string[]>>({
      op: 'branches',
      agent: pane.agent,
      session: pane.session,
      account: pane.account,
      tickets: root.map((j) => j.key),
    })
    for (const job of root) {
      job.path = Array.isArray(paths[job.key]) ? paths[job.key] : undefined
      job.owner = job.path || job.recorded ? job.candidate : undefined
    }
  }
  if (scope && pane && identity(pane) !== identity(current(scope, panes) ?? ({} as Pane))) return denied
  const jobs = root.filter((j) => matches(j, scope, pane))
  const ids = [...new Set(root.flatMap((j) => j.path ?? []))]
  const branches = scope
    ? ids.map((branch, i) => {
        const set = root.filter((j) => j.path?.includes(branch))
        const running = set.filter((j) => j.row.state === 'running').length
        return { branch, label: 'Agent ' + (i + 1), running, waiting: set.length - running }
      })
    : undefined
  const running = jobs.filter((j) => j.row.state === 'running').length
  const size = q.kind === 'summary' ? 3 : 50
  let start = 0
  if (q.cursor || q.locate) {
    const index = jobs.findIndex((j) => j.row.id === (q.cursor || q.locate))
    if (index < 0) return { message: 'Queue changed. Return to the first page.' }
    start = q.cursor ? index : Math.floor(index / size) * size
  }
  const visible =
    q.kind === 'summary' && running >= 3 && running < jobs.length
      ? [...jobs.slice(0, 2), jobs[running]]
      : jobs.slice(start, start + size)
  const {
    sampledAtMs,
    cpuPercent,
    physicalTotalBytes,
    physicalAvailableBytes,
    capacity,
    allocated,
    physicalCapacity,
    uninitialized,
    truncated,
  } = s
  return {
    list: {
      sampledAtMs,
      drives: s.drives?.filter(d=>d.system || !scope || d.drive===pane?.projectDrive)
        .map(d=>({...d,project:scope ? d.drive===pane?.projectDrive : d.project})),
      cpuPercent,
      physicalTotalBytes,
      physicalAvailableBytes,
      capacity,
      allocated,
      physicalCapacity,
      uninitialized,
      truncated,
      physicalAllocated: c.live.reduce((n, j) => n + (j.row.state === 'running' ? (j.row.cores ?? 0) : 0), 0),
      running,
      waiting: jobs.length - running,
      agentCount: scope ? jobs.filter((j) => j.path?.length).length : undefined,
      branches,
      revision: c.revision,
      cursor: jobs[start + size]?.row.id,
      rows: visible.map(({ row: r, path }) =>
        scope
          ? {
              ...r,
              branch: path?.at(-1),
              actions: [],
              previous: undefined,
              next: undefined,
              hiddenBefore: r.rank
                ? r.rank - 1 - jobs.filter((j) => (j.row.rank ?? Infinity) < r.rank!).length
                : undefined,
              origin:
                path?.length === 0
                  ? 'Main session'
                  : (branches?.find((b) => b.branch === path?.at(-1))?.label ?? 'Unknown agent'),
            }
          : r,
      ),
      incomplete: scope
        ? !access.origins
          ? 'Enable chat linking on the PC to see session tasks.'
          : !pane
            ? 'Session identity unavailable.'
            : c.live.some((j) => !j.owner) || root.some((j) => !j.path)
              ? 'Some task origins could not be verified.'
              : undefined
        : undefined,
      notice: !access.schedule && !access.stop ? 'Read only · Manage permissions on the PC.' : undefined,
    },
  }
}

async function preview(c: Peer, q: Extract<Request, { kind: 'preview' }>): Promise<Reply> {
  const job = c.jobs.get(q.id)
  const change = q.change
  if (!job || job.ended || q.revision !== c.revision || !job.row.actions?.includes(change?.action)) return denied
  const { action, cores, previous, next } = change
  let value = cores ?? undefined
  if (
    value !== undefined &&
    (!Number.isSafeInteger(value) || value < 1 || value > 1024 || !['start', 'cores'].includes(action))
  )
    return denied
  if (action === 'move') {
    const band = c.live.filter((j) => j !== job && j.row.state === 'waiting' && j.row.urgent === job.row.urgent)
    const at = next ? band.findIndex((j) => j.row.id === next) : band.length
    if (at < 0 || band[at - 1]?.row.id !== previous || band[at]?.row.id !== next) return denied
    value = at + 1 + (job.row.urgent ? 0 : c.live.filter((j) => j.row.state === 'waiting' && j.row.urgent).length)
  }
  const act = action === 'cores' ? (cores === null ? 'auto' : 'manual') : action
  if (act === 'manual' && !value) return denied
  const p = await native<Preview>({ op: 'schedule', id: job.key, action: act, value })
  if (p.blocked) return { preview: { impact: [], blocked: p.blocked } }
  if (c.revision !== q.revision) return denied
  // Native revision protects preview → commit. Bind the phone's displayed
  // anchors to that same ordered ledger before showing any confirmation.
  const waiting = c.live.filter((j) => j.row.state === 'waiting')
  if (
    !p.waiting ||
    p.waiting.length !== waiting.length ||
    p.waiting.some(([key, urgent], n) => waiting[n].key !== key || waiting[n].row.urgent !== urgent)
  )
    return { preview: { impact: [], blocked: 'Queue changed. Refresh and choose the position again.' } }
  const running = c.live.filter((j) => j.row.state === 'running')
  if (
    !p.running ||
    p.running.length !== running.length ||
    p.running.some(
      ([key, cores, target]) =>
        !running.some((j) => j.key === key && j.row.cores === cores && (j.row.target ?? null) === target),
    )
  )
    return { preview: { impact: [], blocked: 'Core grants changed. Refresh and review again.' } }
  const label = (j: Job) => ['Task #' + j.row.ticket, j.row.title, j.row.origin].filter(Boolean).join(' · ')
  const impact = [label(job) + ' · ' + act]
  if (action === 'start' && job.row.mode !== 'fixed')
    impact.push('The selected grant stays manual until you return it to Auto.')
  let cross = false
  for (const g of p.changes) {
    const donor = c.live.find((j) => j.key === g.id)
    if (!donor) return denied
    if (donor.key !== job.key && (!job.owner || donor.owner !== job.owner)) cross = true
    impact.push(label(donor) + ' · ' + donor.row.cores + ' → ' + g.cores + ' cores')
  }
  for (const other of running) {
    if (other.key === job.key || other.row.mode !== 'auto' || p.changes.some((g) => g.id === other.key)) continue
    impact.push(label(other) + ' · automatic allocation may change from ' + other.row.cores + ' cores')
    if (!job.owner || other.owner !== job.owner) cross = true
  }
  if (p.position) {
    impact.push('Queue position ' + p.position)
    const order = waiting.filter((j) => j.key !== job.key)
    order.splice(p.position - 1, 0, job)
    for (const [index, other] of order.entries()) {
      if (other.key === job.key || other.row.rank === index + 1) continue
      if (!job.owner || other.owner !== job.owner) cross = true
      impact.push(label(other) + ' · position ' + other.row.rank + ' → ' + (index + 1))
    }
  }
  if (action === 'abort' || action === 'cancel') impact.push('This stops the task. Unsaved progress may be lost.')
  const previewId = token()
  for (const [id, p] of c.previews) if (p.until < now() || c.previews.size >= 32) c.previews.delete(id)
  c.previews.set(previewId, {
    key: job.key,
    action: act,
    value,
    expected: p.revision,
    until: now() + 30000,
    cross,
    changes: p.changes,
    position: p.position,
  })
  return { preview: { previewId, impact: [...impact, ...p.warnings], crossSession: cross } }
}

async function reconcile(c: Peer, op: Operation): Promise<Reply> {
  if (op.reply.status !== 'accepted') return op.reply
  const i = op.intent
  const r = c.live.find((j) => j.key === i.key)?.row
  if (!r && i.action === 'requeue') {
    const receipt = await native<{ outcome: string; successor?: string } | null>({ op: 'completion', id: i.key })
    if (receipt?.outcome === 'requeued' && receipt.successor) {
      const next = c.live.find((j) => j.key === receipt.successor)
      op.reply = {
        status: 'applied',
        message: next ? 'Requeued as task #' + next.row.ticket : 'Successor registered.',
      }
    } else if (i.until < now())
      op.reply =
        receipt?.outcome === 'restart-interrupted'
          ? { status: 'failed', message: 'Task stopped. Restart interrupted.' }
          : unknown
    else return { status: 'applying' }
    return op.reply
  }
  const observed = i.changes.every((g) =>
    c.live.some((j) => j.key === g.id && (j.row.state === 'waiting' ? j.row.target : j.row.cores) === g.cores),
  )
  const applied =
    r &&
    observed &&
    (i.action === 'start'
      ? r.state === 'running' && !r.reason
      : i.action === 'manual'
        ? r.target === i.value
        : i.action === 'auto'
          ? r.mode === 'auto'
          : i.action === 'move'
            ? r.rank === i.position
            : i.action === 'urgent'
              ? r.urgent
              : i.action === 'normal'
                ? !r.urgent
                : false)
  if (applied) op.reply = { status: 'applied' }
  else if (!r || i.until < now()) op.reply = unknown
  else return { status: 'applying' }
  return op.reply
}
async function commit(c: Peer, q: Extract<Request, { kind: 'commit' }>): Promise<Reply> {
  if (typeof q.operationId !== 'string' || !/^[a-zA-Z0-9-]{12,80}$/.test(q.operationId)) return denied
  const old = c.operations.get(q.operationId)
  if (old) return old.reply
  const i = c.previews.get(q.previewId)
  c.previews.delete(q.previewId)
  if (!i || now() > i.until || (i.cross && q.crossSession !== true))
    return { status: 'blocked', message: 'Preview expired or confirmation missing.' }
  if (c.operations.size >= 256) c.operations.delete(c.operations.keys().next().value!)
  const op: Operation = { intent: i, reply: { status: 'applying' } }
  c.operations.set(q.operationId, op)
  try {
    const p = await native<Preview>({
      op: 'schedule',
      id: i.key,
      commit: true,
      action: i.action,
      value: i.value,
      expected: i.expected,
    })
    c.until = 0
    i.until = now() + 32000
    op.reply = p.blocked
      ? { status: p.blocked.includes('unconfirmed') ? 'unknown' : 'blocked', message: p.blocked }
      : { status: ['cancel', 'abort'].includes(i.action) ? 'applied' : 'accepted' }
  } catch {
    op.reply = unknown
  }
  return op.reply
}
async function handle(c: Peer, q: Request, active: () => boolean, panes: () => Pane[]): Promise<Reply> {
  if (q.kind === 'commit') return commit(c, q)
  if (q.kind === 'history' || q.kind === 'retention') {
    const canSetRetention = !!access.schedule && !!access.stop
    if (q.kind === 'retention' && !canSetRetention) return denied
    const offset = q.kind === 'history' ? q.offset : 0
    const data = await native<{days:number; more:boolean; rows: (TaskItem & {key:string; exit:number})[]}>(
      q.kind === 'history' ? {op:'history',offset} : {op:'retention',days:q.days},
    )
    if (!active() || c !== peer || c.access !== access) return denied
    const rows = data.rows.map(r => {
      const old = [...c.archived.values()].find(j => j.key === r.key)
      const id = old?.row.id ?? token()
      const row: TaskItem = {
        id, ticket: old?.row.ticket ?? ++c.serial, kind:r.kind, state:'running', urgent:false,
        title: access.titles ? r.title ?? undefined : undefined, elapsedMs:r.elapsedMs,
        endedAt:r.endedAt, cpuMs:r.cpuMs, peakBytes:r.peakBytes, waitMs:r.waitMs,
        cpus:r.cpus, cores:r.cores, threads:r.threads, actions:[],
        outcome: r.outcome === 'finished' ? (r.exit === 0 ? 'Completed' : 'Failed') : r.outcome,
      }
      c.archived.delete(id)
      c.archived.set(id,{key:r.key,row,ended:now()})
      return row
    })
    while(c.archived.size>100) c.archived.delete(c.archived.keys().next().value!)
    return {list:{rows, retentionDays:data.days, canSetRetention, sampledAtMs:Date.now(), revision:'archive',
      allocated:0,running:0,waiting:0,truncated:false,cursor:data.more?String(offset+20):undefined}}
  }
  if (!('id' in q && c.archived.has(q.id))) await refresh(c, panes)
  if (!active() || c !== peer || c.access !== access) return denied
  if (q.kind === 'status') {
    const op = c.operations.get(q.operationId)
    return op ? reconcile(c, op) : unknown
  }
  if (q.kind === 'preview') return preview(c, q)
  if (q.kind === 'list' || q.kind === 'summary') return list(c, q, panes)
  if (!('id' in q) || !['detail', 'tail', 'command'].includes(q.kind)) return denied
  const job = c.jobs.get(q.id) ?? c.archived.get(q.id)
  const pane = q.scope && current(q.scope, panes)
  if (!job || !matches(job, q.scope, pane) || (job.ended && now() - job.ended > 900000)) return denied
  const command = q.kind === 'command'
  const output = q.kind === 'tail'
  if ((command && (!access.commands || job.ended)) || (output && !access.logs)) return denied
  if (q.cursor !== undefined && (typeof q.cursor !== 'string' || !/^b?\d{1,16}$/.test(q.cursor))) return denied
  const before = q.cursor?.startsWith('b') ? Number(q.cursor.slice(1)) : undefined
  const after = q.cursor === undefined || before !== undefined ? undefined : Number(q.cursor)
  if (after !== undefined && (!Number.isSafeInteger(after) || after < 0)) return denied
  const d = await native<Detail | null>({
    op: job.row.endedAt ? 'archive' : 'detail',
    id: job.key,
    command: command || (q.kind === 'detail' && !!access.commands),
    output,
    after,
    before,
    retain: !!(access.logs || access.commands) && !job.ended && !output && !command,
  })
  if (job.row.endedAt && !d) return {message:'Task history expired or unavailable.'}
  if (q.scope && !matches(job, q.scope, current(q.scope, panes))) return denied
  if (command)
    return d?.command
      ? { command: d.command }
      : { message: 'Command unavailable. Older tasks may have no recorded command.' }
  if (output) {
    if (!d) return { message: 'Output expired or unavailable.' }
    const chunks = d.chunks.map((t) => ({ text: t.text, stderr: t.stderr, sequence: t.seq }))
    const first = chunks[0]?.sequence
    return {
      tail: {
        generation: q.id,
        cursor: String(chunks.at(-1)?.sequence ?? after ?? 0),
        older: first && first > 1 ? 'b' + first : undefined,
        gap: d.gap,
        chunks,
        ended: d.state === 'finished' && !d.more,
      },
    }
  }
  const ended = !!job.ended || d?.state === 'finished'
  return {
    detail: {
      access: { titles: !!access.titles, origins: !!access.origins, commands: !!access.commands,
        logs: !!access.logs, schedule: !!access.schedule, stop: !!access.stop },
      row: { ...job.row, actions: ended || q.scope ? [] : job.row.actions },
      outcome: job.row.outcome ?? (ended ? (d?.state === 'finished' ? 'Finished' : 'No longer active') : undefined),
      exitCode: d?.exit ?? undefined,
      command: access.commands ? d?.command : undefined,
      masked: 'Command hidden',
      reveal: !!access.commands && !ended,
      output: access.logs ? (d?.state ?? 'unavailable') : 'Not shared on this device',
    },
  }
}
function validRequest(q: Request) {
  const keys = (v: object, ...allowed: string[]) =>
    !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every((k) => allowed.includes(k))
  const id = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 256
  const optional = (v: unknown) => v === undefined || id(v)
  if ('scope' in q && q.scope !== undefined) {
    const s = q.scope
    if (
      !keys(s, 'workspaceId', 'paneId', 'generation', 'direct', 'branch') ||
      !id(s.workspaceId) ||
      !id(s.paneId) ||
      !optional(s.generation) ||
      !optional(s.branch) ||
      (s.direct !== undefined && typeof s.direct !== 'boolean')
    )
      return false
  }
  switch (q.kind) {
    case 'history':
      return keys(q,'kind','offset') && Number.isSafeInteger(q.offset) && q.offset >= 0
    case 'retention':
      return keys(q,'kind','days') && Number.isInteger(q.days) && q.days >= 1 && q.days <= 90
    case 'list':
    case 'summary':
      return keys(q, 'kind', 'scope', 'locate', 'cursor') && optional(q.locate) && optional(q.cursor)
    case 'command':
    case 'detail':
    case 'tail':
      return keys(q, 'kind', 'id', 'scope', 'cursor') && id(q.id) && optional(q.cursor)
    case 'status':
      return keys(q, 'kind', 'operationId') && id(q.operationId)
    case 'commit':
      return (
        keys(q, 'kind', 'operationId', 'previewId', 'crossSession') &&
        id(q.previewId) &&
        typeof q.crossSession === 'boolean'
      )
    case 'preview':
      return (
        keys(q, 'kind', 'id', 'revision', 'change') &&
        id(q.id) &&
        id(q.revision) &&
        keys(q.change, 'action', 'cores', 'previous', 'next') &&
        optional(q.change.next) &&
        optional(q.change.previous)
      )
    default:
      return false
  }
}
export async function taskControl(q: Request, active: () => boolean, panes: () => Pane[]): Promise<Reply> {
  if (!active() || !q || typeof q !== 'object' || !validRequest(q) || JSON.stringify(q).length > 4096)
    return denied
  if (peer.access !== access) clearControls()
  const c = peer
  try {
    const result = await handle(c, q, active, panes)
    return active() && c === peer && access === c.access ? result : denied
  } catch {
    return { message: 'Task monitor unavailable. Retry shortly.' }
  }
}
