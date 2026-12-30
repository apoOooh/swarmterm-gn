import { useLayoutEffect } from 'react'

const holders = new Set<symbol>()

/** Mark work that exists only in this window's memory, so nothing reloads over it unasked. */
export function useUnsaved(held: boolean) {
  useLayoutEffect(() => {
    if (!held) return
    const holder = Symbol()
    holders.add(holder)
    return () => { holders.delete(holder) }
  }, [held])
}

export const unsaved = () => holders.size > 0
