import { supported, type Pane, type Workspace } from '../../src/remote/protocol'

// One reducer per PC. Only a matching live pane may reclaim a parked draft.
export function draftIdentity(target: string, generation?: string) {
  return JSON.stringify([target, generation])
}

export type Draft = {
  quote?: string
  files?: File[]
  origin?: string
  /** The former `origin` of a recovered copy. Only a label, never a place to send to. */
  from?: string
  text: string
  status: 'draft' | 'pending' | 'unknown' | 'sent' | 'unsent'
  uncertainId?: symbol
  pending?: symbol
  /** A copy of this text is still in the message field on the PC. */
  left?: true
}
type Hold = { key: number; agent: string; action: string }
export type Waiting = Hold & { origin: string; text: string; pending?: symbol }
type State = { active: Draft; previous: Draft[]; waiting: Waiting[] }
type Action =
  | { type: 'files'; origin: string; files: File[] }
  | { type: 'quote'; origin: string; quote?: string }
  | { type: 'edit'; origin: string; text: string }
  | { type: 'navigate'; destination?: string }
  | { type: 'inventory'; rows: Workspace[] }
  | { type: 'send'; id: symbol; item?: Waiting }
  | { type: 'hold'; item: Waiting }
  /** `unsent`: the PC proved that the agent did not get the text. */
  | { type: 'result'; id: symbol; ok: boolean; waiting?: Hold; unsent?: boolean; left?: boolean }
  /** The text on the PC was dealt with. `sent`: it was this copy.
   * `kept`: it was removed, or was other text. `unknown`: maybe sent. */
  | { type: 'leftover'; origin: string; result: 'sent' | 'kept' | 'unknown' }
  | { type: 'cancel'; item: Waiting }
  | { type: 'delivered'; id: symbol }
  | { type: 'stop'; unsent?: symbol }
  | { type: 'discard'; draft: Draft }

const empty: Draft = { text: '', status: 'draft' }
export const initialDrafts: State = { active: empty, previous: [], waiting: [] }

export function answering(p: Pane) {
  return !!p.questionForm && p.questionForm.mode !== 'opener'
}

export function acceptsMessages(p: Pane) {
  return supported(p.agent) && (p.status === 'idle' || p.status === 'working' || p.status === 'blocked' ||
    // No status yet, but the PC sees the empty message field.
    (p.status === 'unknown' && p.input === 'message'))
}

// A held, unrecognised screen may have a fallback. Never transfer that
// offer to a recognised prompt, request or CLI queue, even between updates.
export function sendOffer(p?: Pane) {
  if (!p?.anyway?.id || !p.generation || p.phase === 'exited' || p.question || p.input === 'answer' ||
      p.cliQueue || answering(p) || (p.menu && (p.menu.held !== 'other' || p.menu.review))) return
  return p.anyway
}

// Held text is a message for this conversation, never the answer to another
// question. Only a manual Send may use a blocked pane's text field.
export function canRelease(item: Waiting, w: Workspace, p: Pane) {
  if (item.pending || w.saved || !p.generation || p.agent !== item.agent || !acceptsMessages(p) ||
    item.origin !== draftIdentity(w.id + '/' + p.id, p.generation) ||
    p.action === item.action || p.question || p.menu || p.draft || p.anyway || answering(p)) return false
  return !p.input && (p.status === 'idle' || (p.status === 'working' && !!p.action))
}

function recover({ text, pending, origin: from }: Waiting): Draft {
  return pending ? { text, from, pending, status: 'pending' } : { text, from, status: 'unsent' }
}

// Removing permission to auto-send never removes the copy in this tab.
function stop(state: State): State {
  if (!state.waiting.length) return state
  return { ...state, waiting: [], previous: [...state.waiting.map(recover), ...state.previous] }
}

export function drafts(state: State, action: Action): State {
  const { active, previous, waiting } = state
  switch (action.type) {
    case 'quote':
    case 'edit':
    case 'files': {
      if (active.pending || (active.origin && action.origin !== active.origin)) return state
      const text = action.type === 'edit' ? action.text : active.text
      const quote = action.type === 'quote' ? action.quote : active.quote
      const files = action.type === 'files' ? action.files : active.files
      return {
        ...state, active: text || quote || files?.length ? { text, ...(quote && { quote }), files, origin: action.origin, status: 'draft' } : empty,
      }
    }
    case 'navigate': {
      if (active.pending || (active.origin && active.origin === action.destination)) return state
      const parked = action.destination && previous.find((d) => d.origin === action.destination)
      const rest = parked ? previous.filter((d) => d !== parked) : previous
      return stop({ active: parked || empty, previous: active.origin ? [active, ...rest] : rest, waiting })
    }
    case 'inventory': {
      if (!active.origin && !previous.length && !waiting.length) return state
      const valid = new Map(action.rows.filter((w) => !w.saved).flatMap((w) =>
        w.panes.map((p) => [draftIdentity(w.id + '/' + p.id, p.generation), p] as const),
      ))
      const retain = (d: Draft) => {
        if (!d.origin) return d
        const pane = valid.get(d.origin)
        // Even a transient loss during a send must disarm a late hold acknowledgement.
        return pane && (!d.pending || acceptsMessages(pane)) ? d : { ...d, origin: undefined, from: d.origin }
      }
      const current = retain(active)
      const saved = previous.map(retain)
      const next = (current.quote || current.text || current.files?.length) && !current.origin
        ? { active: empty, previous: [current, ...saved], waiting }
        : { active: current, previous: saved, waiting }
      const item = waiting[0]
      const pane = item && valid.get(item.origin)
      return item && (!pane || pane.agent !== item.agent || !acceptsMessages(pane)) ? stop(next) : next
    }
    case 'delivered': {
      // Only clear the untouched recovery copy for this exact submission.
      const keep = (d: Draft) => d.status !== 'unknown' || d.uncertainId !== action.id
      return { ...state, active: keep(active) ? active : empty, previous: previous.filter(keep) }
    }
    case 'stop': {
      // The next authenticated peer might reuse the very same inventory.
      // Invalidate outstanding IDs now, before accepting any more results.
      const disconnected = stop(state)
      const lost = (d: Draft): Draft => d.pending
        ? { ...d, pending: undefined, uncertainId: d.pending, status: d.pending === action.unsent ? 'unsent' : 'unknown' } : d
      return { ...disconnected, active: lost(active), previous: disconnected.previous.map(lost) }
    }
    case 'cancel': {
      const { item } = action
      if (item.pending || !waiting.includes(item)) return state
      const rest = waiting.filter((m) => m !== item)
      if (active.origin) return { active, waiting: rest, previous: [recover(item), ...previous] }
      return { active: { text: item.text, origin: item.origin, status: 'draft' }, previous, waiting: rest }
    }
    case 'hold':
      if (active.pending || active.origin !== action.item.origin || active.files?.length || waiting[0]?.pending ||
          action.item.text !== (active.quote ?? '') + active.text) return state
      return { active: empty, previous, waiting: [...waiting, action.item] }
    case 'send': {
      const { item, id } = action
      if (active.pending || waiting[0]?.pending) return state
      if (item) return item === waiting[0]
        ? { ...state, waiting: [{ ...item, pending: id }, ...waiting.slice(1)] } : state
      if (!active.text.trim() && !active.files?.length) return state
      return { ...state, active: { ...active, status: 'pending', pending: id } }
    }
    case 'result': {
      const release = waiting[0]?.pending === action.id
      if (release && action.ok && !action.waiting) return { ...state, waiting: waiting.slice(1) }
      // An uncertain manual send may have left text in the desktop pane
      // too. Keep all older messages for recovery instead of typing over it.
      const failedManual = !action.ok && active.pending === action.id && !(action.unsent && !action.left)
      const next = release || failedManual ? stop(state) : state
      if (action.ok && action.waiting && active.pending === action.id && active.origin) {
        const item = { ...action.waiting, origin: active.origin, text: (active.quote ?? '') + active.text }
        return { active: empty, previous, waiting: [...waiting, item] }
      }
      // Generation rotation may have moved this exact send into recovery.
      const resolve = (d: Draft): Draft => {
        if (d.pending !== action.id) return d
        if (action.ok && action.waiting) return { text: (d.quote ?? '') + d.text, from: d.origin ?? d.from, status: 'unsent' }
        if (action.ok && d.origin) return empty
        const status = action.ok ? 'sent' : !action.unsent ? 'unknown' : d.origin ? 'draft' : 'unsent'
        return { ...d, pending: undefined, ...(status === 'unknown' && { uncertainId: action.id }), status, ...(action.left ? { left: true as const } : {}) }
      }
      return { ...next, active: resolve(active), previous: next.previous.map(resolve) }
    }
    case 'leftover': {
      const finish = (d: Draft): Draft => !d.left || d.pending || d.origin !== action.origin ? d
        : action.result === 'sent' ? empty
        : { ...d, left: undefined, ...(action.result === 'unknown' ? { status: 'unknown' as const } : {}) }
      return { ...state, active: finish(active), previous: previous.map(finish).filter(d => d !== empty) }
    }
    case 'discard':
      return { ...state, previous: previous.filter((d) => d !== action.draft) }
  }
}
