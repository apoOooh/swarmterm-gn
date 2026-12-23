import { useLayoutEffect, useRef, useState } from 'react'
import type { Response } from '../../src/remote/protocol'

const LINES = 60
const REFRESH_MS = 1500
export type ReadScreen = () => Promise<Response>

export function useLiveScreen(read?: ReadScreen) {
  const [text, show] = useState<string>()
  const [waiting, wait] = useState(true)
  const validUntil = useRef(0)
  const box = useRef<HTMLPreElement>(null)
  useLayoutEffect(() => {
    if (!read) return
    let timer: number | undefined
    let closed = false
    const refresh = async () => {
      validUntil.current = 0
      wait(true)
      const started = Date.now()
      const reply = await read().catch(() => undefined)
      if (closed) return
      const output = reply && !reply.error && Date.now() - started < REFRESH_MS
        ? reply.output?.trimEnd().split('\n').slice(-LINES).join('\n') : undefined
      if (output) validUntil.current = Date.now() + REFRESH_MS
      show(output || '')
      wait(false)
      timer = window.setTimeout(refresh, REFRESH_MS)
    }
    void refresh()
    return () => {
      closed = true
      validUntil.current = 0
      clearTimeout(timer)
    }
  }, [read])
  useLayoutEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight
  }, [!!text])
  return {
    ready: !read || (!!text && !waiting),
    current: () => !read || Date.now() < validUntil.current,
    content: read && (text === ''
      ? <p role="status">No current screen available. Retrying…</p>
      : <>
          {waiting && text && <small>Refreshing the screen…</small>}
          <pre ref={box} tabIndex={0} aria-label="Screen of this pane" aria-busy={waiting}>
            {text ?? 'Reading the screen…'}
          </pre>
        </>),
  }
}
