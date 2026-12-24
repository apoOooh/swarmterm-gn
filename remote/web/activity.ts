import type { Activity, AgentNode, Message, Page } from '../../src/remote/protocol'

export type Subagent = Extract<Activity, { kind: 'subagent' }>

// An activity row records an event in the parent chat. Only the matching
// child transcript knows when the agent actually started and stopped.
export function agentElapsed({ startedAt, endedAt, state }: AgentNode, now: number) {
  const end = endedAt ?? (state === 'running' ? now : undefined)
  if (startedAt === undefined || !Number.isSafeInteger(startedAt) || startedAt <= 0 ||
      end === undefined || !Number.isSafeInteger(end) || end < startedAt) return
  const seconds = Math.floor((end - startedAt) / 1000)
  const minutes = Math.floor(seconds / 60)
  const pad = (n: number) => String(n % 60).padStart(2, '0')
  if (minutes >= 60) return Math.floor(minutes / 60) + 'h ' + pad(minutes) + 'm'
  if (minutes) return minutes + 'm ' + pad(seconds) + 's'
  return seconds + 's'
}

export function agentMetadata(agent: AgentNode, now: number) {
  const elapsed = agentElapsed(agent, now)
  const status = {
    running: elapsed ? 'Running for ' + elapsed : 'Running',
    completed: elapsed ? 'Completed in ' + elapsed : 'Completed',
    failed: elapsed ? 'Failed after ' + elapsed : 'Failed',
    idle: 'Idle',
    unknown: '',
  }[agent.state]
  return [agent.model?.trim(), agent.effort?.trim(), status].filter(Boolean).join(' · ')
}

export const MAX_PREVIEW_NAMES = 5
type Tool = Extract<Activity, { kind: 'tool' }>
export type Item = { key: string; action: Tool['action'] | 'literal'; label: string; summary?: string; detail?: string }
export type ToolRun = {
  kind: 'tools'
  key: string
  open: boolean
  items: Item[]
  calls: number
  errors: number
  results: number
  names: Set<string>
}
type Row =
  | { kind: 'message'; message: Message }
  | { kind: 'subagent'; key: string; event: Subagent }
  | ToolRun

export function anonymousResult(entry: Item) {
  return entry.action === 'result' && !entry.label
}

// Watches can replace a whole page with new objects for the same events.
// Counts and preview names derive from the ordered items, so comparing those
// items lets React skip the icon tree without hiding a same-key edit.
export function sameRun(a: ToolRun, b: ToolRun) {
  return a.key === b.key && a.open === b.open && a.items.length === b.items.length &&
    a.items.every((entry, index) => {
      const other = b.items[index]
      return entry.key === other.key && entry.action === other.action && entry.label === other.label &&
        entry.summary === other.summary && entry.detail === other.detail
    })
}

// The same applies to rows that are not tools.
export function sameMessage(a: Message, b: Message) {
  return a.key === b.key && a.role === b.role && a.text === b.text && a.at === b.at &&
    (a.media === b.media || JSON.stringify(a.media) === JSON.stringify(b.media))
}

export function sameEvent(a: Subagent, b: Subagent) {
  return a.action === b.action && a.state === b.state && a.name === b.name
}

// Older desktops sent only these exact markers. Never interpret a tool's
// text as Markdown or infer subagent activity from a name like "Agent".
function item({ key, text, activity }: Message): Item {
  if (activity?.kind === 'tool') {
    const { action, name, summary, detail } = activity
    return { key, action, label: name ?? '', summary, detail }
  }
  if (text.startsWith('→ ')) return { key, action: 'call', label: text.slice(2) }
  if (text === '← tool error') return { key, action: 'error', label: '' }
  if (text === '← tool result') return { key, action: 'result', label: '' }
  return { key, action: 'literal', label: text }
}

// Run boundaries belong to one contiguous section. Never pair an error
// with the nearest call: parallel tools can return in any order.
function activityRows(messages: Message[], choices: Map<string, boolean>) {
  const rows: Row[] = []
  for (const m of messages) {
    const last = rows.at(-1)
    if (m.role !== 'tool') {
      rows.push({ kind: 'message', message: m })
    } else if (m.activity?.kind === 'subagent') {
      // Different workers can share a description or a short task name.
      // History already deduplicates messages by their actual keys.
      rows.push({ kind: 'subagent', key: m.key, event: m.activity })
    } else {
      const run: ToolRun = last?.kind === 'tools' ? last : {
        kind: 'tools', key: m.key, open: false, items: [], calls: 0, errors: 0, results: 0, names: new Set(),
      }
      if (run !== last) rows.push(run)
      // Retain the mounted disclosure (and keyboard focus) when an older
      // page extends its left edge or a gap closes around an open run.
      const choice = choices.get(m.key)
      if (choice !== undefined && !run.open && (choice || !choices.has(run.key))) {
        run.key = m.key
        run.open = choice
      }
      const entry = item(m)
      run.items.push(entry)
      if (entry.action === 'call') {
        run.calls++
        // One extra unique name signals a continuation in the summary.
        if (entry.label && run.names.size <= MAX_PREVIEW_NAMES) run.names.add(entry.label)
      } else if (entry.action === 'error') run.errors++
      else if (entry.action === 'result') run.results++
    }
  }
  return rows
}

export function timeline(sections: Page[], choices: Map<string, boolean>) {
  return sections.map(({ older, messages }) => ({ older, rows: activityRows(messages, choices) }))
}

export function toggleRun(choices: Map<string, boolean>, run: ToolRun, open: boolean) {
  const next = new Map(choices)
  // One joined run can contain two previously independent disclosures.
  // Remember an explicit close too, so it doesn't remount and lose focus.
  for (const item of run.items) next.delete(item.key)
  next.set(run.key, open)
  return next
}
