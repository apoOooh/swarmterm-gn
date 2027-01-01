import { useEffect, useRef, useState } from 'react'
import { RECENT_TTL_MS, type Recent, type Response, type ResumeQuery } from '../../src/remote/protocol'
import type { Client } from './client'
import { deferScan, scanDelay } from './recent-scan'

type RequestPage = { query: ResumeQuery; typing?: boolean }

// Each page may supply new memberships for a previously seen conversation.
// Equal titles and times do not prove that two accounts have the same history.
function appendPage(previous: Recent[], page: Recent[]) {
  const rows = new Map(previous.map(row => [row.id, row]))
  for (const row of page) rows.set(row.id, row)
  return [...rows.values()]
}

export function useResumeScan(client: Client, workspaceId: string, catalog: boolean, expire: (expired: boolean) => void) {
  const [pending, request] = useState<RequestPage>({ query: { refresh: true } })
  const [result, setResult] = useState<Response>()
  const [loading, setLoading] = useState(true)
  const [pausing, setPausing] = useState(false)
  const pauseRequested = useRef(false)
  const expiry = useRef<number>(undefined)
  useEffect(() => () => clearTimeout(expiry.current), [])
  useEffect(() => {
    let cancelled = false
    function expiresIn(ms: number) {
      clearTimeout(expiry.current)
      expire(false)
      expiry.current = window.setTimeout(() => {
        pauseRequested.current = true
        expire(true)
      }, Math.min(ms, RECENT_TTL_MS))
    }
    const timer = window.setTimeout(async () => {
      if (pending.query.refresh) {
        deferScan()
        expiresIn(RECENT_TTL_MS)
      }
      let query = pending.query
      // A rare account can have no matches in many consecutive native pages.
      // Stop at the first results or after a bounded run, leaving Load more.
      for (let page = 0; page < 64; page++) {
        const response = await client.request({
          op: 'session.list', workspaceId, forSplit: true, ...(catalog && { resumeQuery: query }),
        })
        if (query.refresh) deferScan()
        if (cancelled) return
        // Only the PC knows whether prior launch handles were invalidated.
        // Absent an updated countdown, keep the original deadline.
        const remaining = response.resumeProgress?.remainingMs
        if (remaining !== undefined) expiresIn(remaining)
        const append = !!query.cursor
        setResult(prior => append && prior?.recent && response.recent
          ? { ...response, recent: appendPage(prior.recent, response.recent) }
          : response)
        const next = response.resumeProgress?.cursor
        if (!catalog || response.error || response.recent?.length !== 0 ||
            !next || next === query.cursor || pauseRequested.current) break
        query = { ...query, cursor: next, refresh: undefined }
      }
      setLoading(false)
      setPausing(false)
    }, pending.query.refresh ? scanDelay() : pending.typing ? 300 : 0)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [client, workspaceId, catalog, pending, expire])

  function load(page: RequestPage) {
    if (!page.query.cursor) setResult(undefined)
    pauseRequested.current = false
    setPausing(false)
    setLoading(true)
    request(page)
  }
  function pause() {
    // Let the PC finish the current page. Its cursor is single-use.
    pauseRequested.current = true
    setPausing(true)
  }
  return { result, load, loading, starting: loading && pending.query.refresh && !result, pause, pausing }
}
