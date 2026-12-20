import type { Message, Page, Response } from '../../src/remote/protocol'

// Each section is contiguous. A watch can advance by more than one whole
// page between polls. Keep both sides visible while reading across that gap.
type Section = Page & { fill?: boolean }
type Read = { before: string; visited: string[] }
export type History = {
  sections: Section[]
  pending?: Read
  stale?: boolean
  error?: string
}
type Action =
  | { type: 'reset' }
  | { type: 'watch'; page?: Page }
  | { type: 'earlier'; before: string }
  | { type: 'reply'; read: Read; response: Response }

export const initialHistory: History = { sections: [] }

function unique(messages: Message[]) {
  return [...new Map(messages.map((m) => [m.key, m])).values()]
}

function join(left: Section, right: Section): Section | undefined {
  const keys = new Set(right.messages.map((m) => m.key))
  if (!left.messages.some((m) => keys.has(m.key))) return
  // Normally the left edge (and any pending read there) stays put. A gap
  // read can span an entire short window and reach even further back.
  const start = right.messages.findIndex((m) => m.key === left.messages[0].key)
  const prefix = start > 0 ? right.messages.slice(0, start) : []
  const messages = unique([...prefix, ...left.messages, ...right.messages])
  return { ...(start > 0 ? right : left), messages }
}

// A sparse scan can produce zero visible rows and a new cursor. Bound
// automatic work across all queued reads, including back-to-back watches.
// The buttons remain available for the next deliberate attempt.
function advance(state: History, visited: string[] = [], cursor?: string): History {
  if (state.pending) return state
  const next = cursor ? undefined : state.sections.find((s) => s.fill)
  const before = cursor ?? next?.older
  if (!before) return state
  if (visited.length >= 8 || visited.includes(before)) {
    return { ...state, sections: state.sections.map((s) => s.fill ? { ...s, fill: false } : s) }
  }
  const sections = next ? state.sections.map((s) => s === next ? { ...s, fill: false } : s) : state.sections
  return { ...state, sections, pending: { before, visited } }
}

function watch(state: History, page?: Page): History {
  const tail = state.sections.at(-1)
  if (!tail || (!tail.messages.length && (!state.pending || tail.older === page?.older))) {
    if (!page) return initialHistory
    return { ...state, sections: [{ ...page, messages: unique(page.messages) }] }
  }
  if (!page?.found || !page.messages.length) return { ...state, stale: true }
  const sections = state.sections.slice()
  const joined = join(tail, page)
  if (joined) {
    sections[sections.length - 1] = joined
  } else if (page.older) {
    sections.push({ ...page, messages: unique(page.messages), fill: true })
  } else {
    // An authoritative replacement with no continuation (e.g. a rewritten file).
    return { sections: [{ ...page, messages: unique(page.messages) }] }
  }
  return advance({ ...state, sections, stale: false })
}

function prepend(state: History, read: Read, response: Response): History {
  // Reset, pane changes and even a return to the same pane invalidate the
  // *request*, regardless of whether a cursor string happens to match.
  if (read !== state.pending) return state
  const visited = [...read.visited, read.before]
  const next = { ...state, pending: undefined }
  const sections = state.sections.slice()
  let index = sections.findIndex((s) => s.older === read.before)
  if (index < 0) return advance(next, visited)
  const { page, error } = response
  if (error || !page?.found) {
    return advance({ ...next, error: error || 'Could not read earlier messages. Try again.' }, visited)
  }
  const current = sections[index]
  const known = new Set(current.messages.map((m) => m.key))
  const added = unique(page.messages).filter((m) => !known.has(m.key))
  sections[index] = { ...page, messages: [...added, ...current.messages] }
  const gap = index
  while (index) {
    const joined = join(sections[index - 1], sections[index])
    if (!joined) {
      // Reaching the beginning without a single shared key proves this
      // snapshot replaced the file. Don't splice an unrelated prefix onto it.
      if (!sections[index].older) sections.splice(0, index)
      break
    }
    sections.splice(index - 1, 2, joined)
    index--
  }
  const more = gap ? index === gap : !added.length
  return advance({ ...next, sections }, visited, more ? page.older : undefined)
}

export function history(state: History, action: Action): History {
  switch (action.type) {
    case 'reset': return initialHistory
    case 'watch': return watch(state, action.page)
    case 'earlier':
      if (state.pending || !state.sections.some((s) => s.older === action.before)) return state
      return { ...state, error: undefined, pending: { before: action.before, visited: [] } }
    case 'reply': return prepend(state, action.read, action.response)
  }
}
