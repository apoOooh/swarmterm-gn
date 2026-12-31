import { useLayoutEffect } from 'react'
import type { Pane, Workspace } from '../../src/remote/protocol'

// Live panes rotate their own generation. A saved pane instead belongs to
// a versioned workspace snapshot. Never cache an unverified legacy row.
export function readingKey(workspace?: Workspace, pane?: Pane) {
  if (!workspace || !pane) return
  const generation = workspace.saved ? workspace.generation : pane.generation
  if (generation) return JSON.stringify([workspace.id, pane.id, workspace.saved, generation])
}

export function pruneReadings<T>(rows: Workspace[], chats: Map<string, T>, live?: string) {
  const valid = new Set<string>()
  let keepLive = false
  for (const workspace of rows) for (const pane of workspace.panes) {
    const key = readingKey(workspace, pane)
    if (!key) continue
    if (pane.history) valid.add(key)
    if (!workspace.saved && key === live) keepLive = true
  }
  for (const key of chats.keys()) if (!valid.has(key)) chats.delete(key)
  return keepLive
}

// Only opaque keys go in browser state. Routes, device IDs and selection
// handles live here except for the one-time explicit reload handoff. No commands are stored.
export type Route = {
  pc?: string
  notice?: string
  alertAccount?: string
  adminWait?: string
  recentId?: string
  reloading?: boolean
  saved?: boolean
  target?: string
  generation?: string
  live?: boolean
  branch?: string
  media?: string
  recent?: { id: string; scope: string; resume?: string }
  preview?: string
}

type Entry = { id: string; route: Route }
type Browser = Pick<History, 'go' | 'pushState' | 'replaceState'>
export class Trail {
  private entries: Entry[] = []
  private index = -1
  constructor(private browser: Browser) {}
  get current(): Route { return this.entries[this.index]?.route ?? {} }
  get previous(): Route | undefined { return this.entries[this.index - 1]?.route }
  visit(route: Route, replace = false) {
    const id = crypto.randomUUID()
    const rewrite = replace || this.index < 0
    try {
      if (rewrite) this.browser.replaceState({ visit: id }, '')
      else this.browser.pushState({ visit: id }, '')
    } catch {
      // Navigation must still work when a browser rate limits pushState.
      this.entries = [{ id, route }]
      this.index = 0
      return
    }
    if (rewrite) {
      this.index = Math.max(0, this.index)
      this.entries[this.index] = { id, route }
    } else {
      this.entries.splice(++this.index, Infinity, { id, route })
      if (this.entries.length > 128) {
        this.entries.shift()
        this.index--
      }
    }
  }
  back(steps = 1) {
    if (steps <= 0 || this.index < steps) return false
    this.browser.go(-steps)
    return true
  }
  restore(state: unknown, blocked: (next: Route) => boolean) {
    const id = (state as { visit?: unknown } | null)?.visit
    const index = this.entries.findIndex(entry => entry.id === id)
    if (index < 0 || index === this.index) return false
    if (blocked(this.entries[index].route)) {
      this.browser.go(this.index - index)
      return false
    }
    this.index = index
    return true
  }
}

export const trail = new Trail(globalThis.history)

// Exactly one active owner, either the PC list or a connected session.
// Back cancels an open decision first, and can never accept a dialog.
export function useTraversal(restore: ((route: Route) => void) | undefined, block: (route: Route) => boolean) {
  useLayoutEffect(() => {
    if (!restore) return
    function traverse(event: PopStateEvent) {
      if (location.hash) return
      const moved = trail.restore(event.state, route => {
        const selector = 'dialog[open]:not(.media-dialog)'
        const modal = document.activeElement?.closest<HTMLDialogElement>(selector)
          ?? document.querySelector<HTMLDialogElement>(selector)
        if (modal) {
          // Match Escape, including dialogs with only an onClose handler.
          if (modal.dispatchEvent(new Event('cancel', { cancelable: true })) && modal.open) modal.close()
          return true
        }
        return block(route)
      })
      if (moved) restore?.(trail.current)
    }
    window.addEventListener('popstate', traverse)
    return () => window.removeEventListener('popstate', traverse)
  })
}
