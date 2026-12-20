import type { Message, Page, Response } from '../../src/remote/protocol'

// Each section is contiguous. A watch can advance by more than one whole
// page between polls. Keep both sides visible while reading across that gap.
type Section = Page & { fill?: boolean }
type Read = { before: string; visited: string[] }
export type History = {
  sections: Section[]
  pending?: Read
  sparse?: string
  queuedSparse?: string
  stale?: boolean
  error?: string
}
type Action =
  | { type: 'reset' }
  | { type: 'suspend' }
  | { type: 'watch'; page?: Page }
  | { type: 'earlier'; before: string }
  | { type: 'reply'; read: Read; response: Response }

export const initialHistory: History = { sections: [] }

function unique(messages: Message[]) {
  return [...new Map(messages.map((m) => [m.key, m])).values()]
}

function join(left: Section, right: Section): Section | undefined {
  // An exhausted all-filtered gap contains no replacement transcript.
  if (!right.messages.length && !right.older) return { ...left, truncated: left.truncated || right.truncated }
  const keys = new Set(right.messages.map((m) => m.key))
  if (!left.messages.some((m) => keys.has(m.key))) return
  // Normally the left edge (and any pending read there) stays put. A gap
  // read can span an entire short window and reach even further back.
  const start = right.messages.findIndex((m) => m.key === left.messages[0].key)
  const prefix = start > 0 ? right.messages.slice(0, start) : []
  const messages = unique([...prefix, ...left.messages, ...right.messages])
  return { ...(start > 0 ? right : left), messages, truncated: left.truncated || right.truncated }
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
  const sparse = page?.found && !page.messages.length ? page.older : undefined
  if (!tail || (!tail.messages.length && !tail.older)) {
    // A new session can appear in inventory before its first file write.
    // Keep the new view empty through the same grace period as later reads.
    if (!page?.found) return { ...initialHistory, stale: true }
    return { ...state, stale: false, sparse, sections: [{ ...page, messages: unique(page.messages) }] }
  }
  if (!page?.found) return { ...state, stale: true }
  // An empty tail may consist entirely of filtered records. Only a new
  // cursor can lead to unseen messages. Don't restart a completed or
  // bounded scan on an unchanged watch, including after reconnecting.
  const known = !sparse || state.sparse === sparse || state.sections.some((s) => s.older === sparse)
  if (!page.messages.length && (known || !tail.messages.length)) {
    // A newer sparse window says nothing about how far the current scan
    // has reached. Keep its cursor even between gestures and remember just
    // the latest window to check once the scan finds a row or reaches BOF.
    const queuedSparse = known ? state.queuedSparse : sparse
    // Keep the same section references on a no-op. A redundant follow()
    // can swallow a gesture before WebKit delivers its scroll event.
    const fresh = state.stale || queuedSparse !== state.queuedSparse
      ? { ...state, stale: false, queuedSparse } : state
    if (!page.truncated || tail.truncated) return advance(fresh)
    return advance({ ...fresh, sections: [...state.sections.slice(0, -1), { ...tail, truncated: true }] })
  }
  const sections = state.sections.slice()
  const updated = { ...state, sections, sparse, queuedSparse: undefined, stale: false }
  if (!tail.messages.length) {
    // A visible watch may itself close the gap. A disjoint one still
    // needs the preceding scan, including any in-flight response.
    const previous = sections.at(-2)
    const bridged = previous && join(previous, page)
    if (bridged) {
      sections.splice(-2, 2, { ...bridged, truncated: bridged.truncated || tail.truncated })
      return advance(updated)
    }
    if (tail.older === page.older || (!previous && !state.pending && tail.older === state.sparse)) {
      sections[sections.length - 1] = {
        ...tail, ...page, truncated: tail.truncated || page.truncated, messages: unique(page.messages),
      }
      return advance(updated)
    }
  }
  const joined = join(sections[sections.length - 1], page)
  if (joined) {
    sections[sections.length - 1] = joined
  } else if (page.older) {
    sections.push({ ...page, messages: unique(page.messages), fill: true })
  } else {
    // An authoritative replacement with no continuation (e.g. a rewritten file).
    return { sections: [{ ...page, messages: unique(page.messages) }] }
  }
  return advance(updated)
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
  sections[index] = { ...page, truncated: current.truncated || page.truncated, messages: [...added, ...current.messages] }
  const gap = index
  const scanningTail = index === sections.length - 1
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
  if (scanningTail && state.queuedSparse && (added.length || !page.older)) {
    const older = state.queuedSparse
    const queued = { messages: [], older, found: true, truncated: false, fill: true }
    // With no visible rows anywhere, replace only the exhausted empty
    // placeholder. Otherwise check the new gap under the same read budget.
    if (sections.length === 1 && !sections[0].messages.length) {
      sections[0] = { ...queued, truncated: sections[0].truncated }
    } else sections.push(queued)
    next.sparse = older
    next.queuedSparse = undefined
  }
  return advance({ ...next, sections }, visited, more ? page.older : undefined)
}

export function history(state: History, action: Action): History {
  switch (action.type) {
    case 'reset': return initialHistory
    case 'suspend':
      // Discard the request identity. A fresh, verified watch can resume
      // filling an interrupted gap, never a command or a user's old read.
      return {
        sections: state.sections.map((s, i) =>
          i && s.older === state.pending?.before ? { ...s, fill: true } : s),
        sparse: state.sparse,
        queuedSparse: state.queuedSparse,
      }
    case 'watch': return watch(state, action.page)
    case 'earlier':
      if (state.pending || !state.sections.some((s) => s.older === action.before)) return state
      return { ...state, error: undefined, pending: { before: action.before, visited: [] } }
    case 'reply': return prepend(state, action.read, action.response)
  }
}
