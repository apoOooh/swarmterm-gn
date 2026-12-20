import type { Activity, Message, Page } from '../../src/remote/protocol'

export type Subagent = Extract<Activity, { kind: 'subagent' }>
export const MAX_PREVIEW_NAMES = 5
type Tool = Extract<Activity, { kind: 'tool' }>
type Item = { key: string; action: Tool['action'] | 'literal'; label: string }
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

// Older desktops sent only these exact markers. Never interpret a tool's
// text as Markdown or infer subagent activity from a name like "Agent".
function item({ key, text, activity }: Message): Item {
  if (activity?.kind === 'tool') {
    return { key, action: activity.action, label: activity.name ?? '' }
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
      const event = m.activity
      // Some providers repeat the same named completion in a wait notice.
      // Anonymous updates or new requests may refer to independent workers.
      if (event.action === 'update' && event.name && last?.kind === 'subagent' &&
        last.event.action === 'update' && last.event.name === event.name && last.event.state === event.state) continue
      rows.push({ kind: 'subagent', key: m.key, event })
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
