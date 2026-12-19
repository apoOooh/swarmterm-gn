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
  before?: string
}
export type Pane = {
  id: string
  name: string
  agent: string
  status: string
  generation?: string
  action?: string
  history: boolean
  question?: string
}
export type Workspace = { id: string; name: string; saved: boolean; panes: Pane[] }
export type Message = { role: 'assistant' | 'user' | 'tool'; text: string; at?: string; key: string }
export type Page = { messages: Message[]; older?: string; truncated: boolean; found: boolean }
export type Response = {
  id: string
  error?: string
  workspaces?: Workspace[]
  recent?: Array<{ id: string; name: string; agent: string; updatedAtMs: number }>
  page?: Page
  output?: string
  event?: string
  target?: string
  generation?: string
  note?: string
}
export function supported(agent?: string) {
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
  for (let i = end - 1; i >= 0 && messages.length < 60; i--) {
    size += rows[i].value.length
    if (size > 128000 && messages.length) break
    messages.unshift({ ...rows[i].m, key: await key(rows[i]) })
  }
  return {
    found: thread.found,
    truncated: thread.truncated,
    messages,
    older: end > messages.length ? messages[0]?.key : undefined,
  }
}
