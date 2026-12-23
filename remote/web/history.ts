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
  /** The PC looked and the conversation has no transcript yet. */
  absent?: boolean
  error?: string
  errorBefore?: string
}
type Action =
  | { type: 'reset' }
  | { type: 'restore'; previous: History }
  | { type: 'suspend' }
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
  // A later scan can fill a hole between shared rows. Insert each new
  // group before its next shared key instead of appending it after the tail.
  const positions = new Map(left.messages.map((m, i) => [m.key, i]))
  const messages: Message[] = []
  let from = 0, pending = 0
  for (const [i, row] of right.messages.entries()) {
    const at = positions.get(row.key)
    if (at === undefined || at < from) continue
    messages.push(...left.messages.slice(from, at), ...right.messages.slice(pending, i + 1))
    from = at + 1
    pending = i + 1
  }
  messages.push(...left.messages.slice(from), ...right.messages.slice(pending))
  return { ...(start > 0 ? right : left), messages, truncated: left.truncated || right.truncated }
}

// A sparse scan can finish between two windows that now overlap. Reconcile
// both neighbours before rendering, looking past empty scans but retiring
// their cursors only when shared message keys prove the gap has closed.
function reconcile(sections: Section[], index: number) {
  const current = sections[index]
  if (!current.messages.length) {
    if (current.older || sections.length === 1) return index
    // An exhausted all-filtered scan contains no replacement transcript.
    sections.splice(index, 1)
    const adjacent = Math.max(0, index - 1)
    if (current.truncated) sections[adjacent] = { ...sections[adjacent], truncated: true }
    return adjacent
  }
  for (const step of [-1, 1]) {
    let other = index + step
    while (sections[other]) {
      if (!sections[other].messages.length) {
        other += step
        continue
      }
      const first = Math.min(index, other), last = Math.max(index, other)
      const merged = join(sections[first], sections[last])
      if (!merged) break
      for (let i = first + 1; i < last; i++) merged.truncated ||= sections[i].truncated
      sections.splice(first, last - first + 1, merged)
      index = first
      other = index + step
    }
  }
  return index
}

// A sparse scan can produce zero visible rows and a new cursor. Bound
// automatic work across all queued reads, including back-to-back watches.
// The buttons remain available for the next deliberate attempt.
function advance(state: History, visited: string[] = [], cursor?: string): History {
  if (state.errorBefore && !state.sections.some((s) => s.older === state.errorBefore)) {
    state = { ...state, error: undefined, errorBefore: undefined }
  }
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
    // A newer PC confirms that nothing was written so far.
    if (!page?.found) return page?.absent ? { ...initialHistory, absent: true } : { ...initialHistory, stale: true }
    return { ...state, stale: false, absent: false, sparse, sections: [{ ...page, messages: unique(page.messages) }] }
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
  const incoming = { ...page, messages: unique(page.messages) }
  const replace = !tail.messages.length && (tail.older === page.older ||
    (sections.length === 1 && !state.pending && tail.older === state.sparse))
  if (replace) {
    sections[sections.length - 1] = { ...incoming, fill: tail.fill, truncated: tail.truncated || page.truncated }
  } else sections.push(incoming)
  const last = sections.length - 1
  const first = reconcile(sections, last)
  if (first === last && !replace) {
    // A disjoint watch without a continuation replaces the file.
    if (!page.older) return { sections: [incoming] }
    sections[last] = { ...incoming, fill: true }
  } else if (first < last && sections[first].older) {
    // A wider watch may extend the section without closing its left gap.
    // The pending page can still contain unseen rows beyond this window.
    const edge = state.sections[first]
    if (edge.older && edge.older === state.pending?.before) sections[first].older = edge.older
    if (edge.fill) sections[first].fill = true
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
  const index = sections.findIndex((s) => s.older === read.before)
  if (index < 0) return advance(next, visited)
  const { page, error } = response
  if (error || !page?.found) {
    const message = error || 'Could not read earlier messages. Try again.'
    return advance({ ...next, errorBefore: read.before, error: message }, visited)
  }
  const current = sections[index]
  const known = new Set(current.messages.map((m) => m.key))
  const added = unique(page.messages).filter((m) => !known.has(m.key))
  sections[index] = { ...page, truncated: current.truncated || page.truncated, messages: [...added, ...current.messages] }
  const scanningTail = index === sections.length - 1
  const first = reconcile(sections, index)
  const merged = sections[first]
  // Reaching the beginning without a shared key proves this snapshot
  // replaced the file. Don't splice an unrelated prefix onto it.
  if (first && !merged.older) sections.splice(0, first)
  const more = index ? first === index : !added.length && !!page.older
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
  return advance({ ...next, sections }, visited, more ? merged.older : undefined)
}

export function history(state: History, action: Action): History {
  switch (action.type) {
    case 'restore': return history(action.previous, { type: 'suspend' })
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
      return { ...state, error: undefined, errorBefore: undefined, pending: { before: action.before, visited: [] } }
    case 'reply': return prepend(state, action.read, action.response)
  }
}
