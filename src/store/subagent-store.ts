import { create } from 'zustand'
import { applySubagentEdge, type SubagentEdge, type SubagentEntry } from '@/lib/subagent-count'

/** Running subagents per pane (SWA-110), keyed by terminalId; rules in
 *  `lib/subagent-count`. Memory only: a respawn ends every subagent. */
export interface SubagentStore {
  byId: Record<string, SubagentEntry>
  /** Last session id seen per pane (`agent:session`). */
  sessions: Record<string, string>
  note: (terminalId: string, edge: SubagentEdge, now: number) => void
  noteLimit: (terminalId: string, generation: number, at: number) => void
  /** A different session in the same pane (/clear, /resume) has none of the
   *  old one's subagents. NOT SessionStart as such: Claude Code also sends it
   *  on auto-compaction, with the same session id, while background
   *  subagents keep running. */
  noteSession: (terminalId: string, sessionId: string) => void
}

export const useSubagentStore = create<SubagentStore>((set) => ({
  byId: {},
  sessions: {},
  note: (terminalId, edge, now) =>
    set((s) => ({ byId: { ...s.byId, [terminalId]: applySubagentEdge(s.byId[terminalId], edge, now) } })),
  noteLimit: (terminalId, generation, at) =>
    set((s) => {
      const current = s.byId[terminalId]
      if (!current || current.generation !== generation || !current.count || current.lastEdgeAt >= at) return s
      return { byId: { ...s.byId, [terminalId]: { ...current, interrupted: true } } }
    }),
  noteSession: (terminalId, sessionId) =>
    set((s) => {
      const prev = s.sessions[terminalId]
      if (prev === sessionId) return s
      const sessions = { ...s.sessions, [terminalId]: sessionId }
      if (prev === undefined || !(terminalId in s.byId)) return { sessions }
      const byId = { ...s.byId }
      delete byId[terminalId]
      return { sessions, byId }
    })
}))
