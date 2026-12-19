import type { Workspace } from '../../src/remote/protocol'

// One reducer per PC. Only a matching live pane may reclaim a parked draft.
export function draftIdentity(target: string, generation?: string) {
  return JSON.stringify([target, generation])
}

export type Draft = {
  origin?: string
  text: string
  status: 'draft' | 'pending' | 'unknown' | 'sent'
  pending?: symbol
}
type State = { active: Draft; previous: Draft[] }
type Action =
  | { type: 'edit'; origin: string; text: string }
  | { type: 'navigate'; destination?: string }
  | { type: 'inventory'; rows: Workspace[] }
  | { type: 'send'; id: symbol }
  | { type: 'result'; id: symbol; ok: boolean }
  | { type: 'discard'; draft: Draft }

const empty: Draft = { text: '', status: 'draft' }
export const initialDrafts: State = { active: empty, previous: [] }

export function drafts(state: State, action: Action): State {
  const { active, previous } = state
  switch (action.type) {
    case 'edit':
      if (active.pending) return state
      return {
        active: action.text ? { text: action.text, origin: action.origin, status: 'draft' } : empty,
        previous,
      }
    case 'navigate': {
      if (active.pending || active.origin === action.destination) return state
      const parked = action.destination && previous.find((d) => d.origin === action.destination)
      const rest = parked ? previous.filter((d) => d !== parked) : previous
      return { active: parked || empty, previous: active.text ? [active, ...rest] : rest }
    }
    case 'inventory': {
      // Only a desktop inventory invalidates drafts. A transport outage does not.
      if (!active.text && !previous.length) return state
      const valid = new Set(action.rows.flatMap((w) =>
        w.panes.map((p) => draftIdentity(w.id + '/' + p.id, p.generation)),
      ))
      const retain = (d: Draft) => d.origin && !valid.has(d.origin) ? { ...d, origin: undefined } : d
      const current = retain(active)
      const saved = previous.map(retain)
      return current.text && !current.origin
        ? { active: empty, previous: [current, ...saved] }
        : { active: current, previous: saved }
    }
    case 'send':
      if (!active.text.trim() || active.pending) return state
      return { active: { ...active, status: 'pending', pending: action.id }, previous }
    case 'result': {
      // Generation rotation may have moved this exact send into recovery.
      const resolve = (d: Draft): Draft => {
        if (d.pending !== action.id) return d
        if (action.ok && d.origin) return empty
        return { text: d.text, origin: d.origin, status: action.ok ? 'sent' : 'unknown' }
      }
      return { active: resolve(active), previous: previous.map(resolve) }
    }
    case 'discard':
      return { active, previous: previous.filter((d) => d !== action.draft) }
  }
}
