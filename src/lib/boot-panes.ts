import { create } from 'zustand'

// Only the desktop can establish this list, from the native takeover.
// Never persist it in a workspace or infer it from a reused terminal ID.
export const useBootPanes = create<{ spawns: ReadonlyMap<string, string> }>(() => ({ spawns: new Map() }))

export function beforeSignIn(id: string, spawn: string | undefined) {
  return !!spawn && useBootPanes.getState().spawns.get(id) === spawn
}
