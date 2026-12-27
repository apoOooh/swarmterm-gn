/** The desktop review surface is the only consumer of command text.
 * Keep these objects out of app state, logs and notifications. */
export interface TaskRequest {
  taskId: string
  pane: string
  agent: string
  cwd: string
  title?: string | null
  command: string
  kind: 'build' | 'test'
  maxRunMinutes: number
  waitMinutes: number
  priority: 'Idle' | 'BelowNormal'
  urgent: boolean
  noRebalance: boolean
  expiresInSeconds: number
}
export interface Offer {
  key: symbol
  request: TaskRequest
  deadline: number
}

function valid(request: TaskRequest): boolean {
  const { taskId, pane, agent, cwd, command, kind, maxRunMinutes, waitMinutes,
    priority, urgent, noRebalance, expiresInSeconds } = request
  const title = request.title
  if (title != null && (typeof title !== 'string' || !title.trim() ||
    /[\p{Cc}\p{Zl}\p{Zp}\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u206f\ufeff]/u.test(title) ||
    new TextEncoder().encode(title).length > 320 ||
    Array.from(new Intl.Segmenter().segment(title)).length > 80)) return false
  return [taskId, pane, agent, cwd, command].every(part =>
    typeof part === 'string' && part.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(part)) &&
    new TextEncoder().encode(command).length <= 4096 &&
    (kind === 'build' || kind === 'test') && (priority === 'Idle' || priority === 'BelowNormal') &&
    typeof urgent === 'boolean' && typeof noRebalance === 'boolean' &&
    Number.isInteger(maxRunMinutes) && maxRunMinutes >= 1 && maxRunMinutes <= 120 &&
    Number.isInteger(waitMinutes) && waitMinutes >= 1 && waitMinutes <= 360 &&
    Number.isFinite(expiresInSeconds) && expiresInSeconds > 0 && expiresInSeconds <= 120
}

/** Stable object identity pins an open review to one immutable payload. */
export function reconcileRequests(previous: Offer[], incoming: TaskRequest[], now: number): Offer[] {
  return incoming.flatMap(request => {
    if (!valid(request) || incoming.filter(item => item.taskId === request.taskId).length !== 1) return []
    const before = previous.find(item => item.request.taskId === request.taskId)
    const deadline = Math.min(before?.deadline ?? Infinity, now + 1000 * request.expiresInSeconds)
    if (deadline <= now) return []
    const same = before && request.title === before.request.title && (Object.keys(request) as (keyof TaskRequest)[])
      .every(key => key === 'expiresInSeconds' || request[key] === before.request[key])
    return [{ key: same ? before.key : Symbol(), request: same ? before.request : request, deadline }]
  })
}
