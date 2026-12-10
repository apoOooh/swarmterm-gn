import { create } from 'zustand'
import { applySubagentEdge, type SubagentEdge, type SubagentEntry } from '@/lib/subagent-count'

/** Running subagents per pane (SWA-110), keyed by terminalId; rules in
 *  `lib/subagent-count`. Memory only: a respawn ends every subagent. */
export interface SubagentStore {
  byId: Record<string, SubagentEntry>
  note: (terminalId: string, edge: SubagentEdge, now: number) => void
  clear: (terminalId: string) => void
}

export const useSubagentStore = create<SubagentStore>((set) => ({
  byId: {},
  note: (terminalId, edge, now) =>
    set((s) => ({ byId: { ...s.byId, [terminalId]: applySubagentEdge(s.byId[terminalId], edge, now) } })),
  clear: (terminalId) =>
    set((s) => {
      if (!(terminalId in s.byId)) return s
      const byId = { ...s.byId }
      delete byId[terminalId]
      return { byId }
    })
}))
