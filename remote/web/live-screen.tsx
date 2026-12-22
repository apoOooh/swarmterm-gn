import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Response } from '../../src/remote/protocol'

const LINES = 60
const REFRESH_MS = 1500

/** The end of the pane's screen, kept current while a decision depends on it. */
export function LiveScreen({ read }: { read: () => Promise<Response> }) {
  const [text, show] = useState<string>()
  const box = useRef<HTMLPreElement>(null)
  const latest = useRef(read)
  latest.current = read
  useEffect(() => {
    let timer: number | undefined
    let closed = false
    async function refresh() {
      const reply = await latest.current()
      if (closed) return
      if (reply.output !== undefined) show(reply.output.trimEnd().split('\n').slice(-LINES).join('\n'))
      else show(old => old ?? 'The screen could not be read. Cancel and open Live output.')
      timer = window.setTimeout(refresh, REFRESH_MS)
    }
    void refresh()
    return () => {
      closed = true
      clearTimeout(timer)
    }
  }, [])
  useLayoutEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight
  }, [text === undefined])
  return <pre ref={box} tabIndex={0} aria-label="Screen of this pane">{text ?? 'Reading the screen…'}</pre>
}
