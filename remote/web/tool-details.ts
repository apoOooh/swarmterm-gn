import { createContext, useEffect, useRef, useState } from 'react'
import type { Response, ThreadRead, ToolDetail } from '../../src/remote/protocol'
import type { History } from './history'

export type OpenTool = {
  handle: string
  /** A read is due or running. The previous content stays visible meanwhile. */
  wanted: boolean
  content?: ToolDetail
  error?: string
  /** The connection ended first. Read again once the chat is back. */
  interrupted?: boolean
}
export type OpenTools = Map<string, OpenTool>

export const ToolDetails = createContext<{
  open: OpenTools
  toggle: (key: string, handle: string) => void
  retry: (key: string) => void
}>({ open: new Map(), toggle: () => {}, retry: () => {} })

// Follow each open row through a new page: its handle changes when the PC
// restarts, a waiting call may have its result now, and a replaced
// transcript no longer contains the row at all.
export function refresh(open: OpenTools, sections: History['sections']): OpenTools {
  if (!open.size || !sections.length) return open
  const handles = new Map<string, string | undefined>()
  for (const { messages } of sections) {
    for (const { key, activity } of messages) {
      if (open.has(key)) handles.set(key, activity?.kind === 'tool' ? activity.detail : undefined)
    }
  }
  const next: OpenTools = new Map()
  let changed = false
  for (const [key, entry] of open) {
    const handle = handles.get(key)
    const due = entry.interrupted || entry.content?.state === 'pending' || !!(entry.error && handle !== entry.handle)
    if (!handle) changed = true
    else if (handle !== entry.handle || (due && !entry.wanted)) {
      next.set(key, { ...entry, handle, wanted: entry.wanted || due })
      changed = true
    } else next.set(key, entry)
  }
  return changed ? next : open
}

export function useToolDetails(
  request: (read: ThreadRead) => Promise<Response>,
  sections: History['sections'],
) {
  const [open, set] = useState<OpenTools>(() => new Map())
  const latest = useRef(request)
  latest.current = request
  const reading = useRef(false)
  useEffect(() => set((current) => refresh(current, sections)), [sections])
  // One read at a time. The PC drops a connection with too many requests
  // in flight, and it shares that budget with sending and paging.
  useEffect(() => {
    if (reading.current) return
    const next = [...open].find(([, entry]) => entry.wanted)
    if (!next) return
    const [key, { handle }] = next
    reading.current = true
    void latest.current({ op: 'tool.get', detail: handle }).then(({ id, tool, error }) => {
      reading.current = false
      set((current) => {
        // Always publish a new map, so the next waiting row gets its turn
        // even when this one was closed or replaced during the read.
        const result = new Map(current)
        const entry = result.get(key)
        if (entry?.handle === handle) {
          // A reply without an ID never came from the PC.
          const interrupted = !id
          result.set(key, {
            handle, wanted: false, interrupted,
            content: tool ?? entry.content,
            error: interrupted || tool || entry.content ? undefined : error || 'Details unavailable.',
          })
        }
        return result
      })
    })
  }, [open])
  // Functional updates only: these callbacks outlive a single render.
  return {
    open,
    toggle: (key: string, handle: string) => set((current) => {
      const next = new Map(current)
      if (!next.delete(key)) next.set(key, { handle, wanted: true })
      return next
    }),
    retry: (key: string) => set((current) => {
      const entry = current.get(key)
      return entry ? new Map(current).set(key, { handle: entry.handle, wanted: true }) : current
    }),
    clear: () => set(new Map()),
  }
}
