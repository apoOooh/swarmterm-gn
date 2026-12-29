import { useLayoutEffect, useRef, useState } from 'react'
import type { Response } from '../../src/remote/protocol'

const REFRESH_MS = 1500
export type ReadScreen = () => Promise<Response>

// Keep the CLI's actual text, including its cursor. Only emphasize a unique
// marker. Two prompts or a plain question are ambiguous.
export function ChoiceText({ text }: { text: string }) {
  const [marked, another] = text.matchAll(/^[ \t]*[›»❯>][ \t]*\S.*$/gm)
  if (!marked || another) return text
  const { 0: line, index: start } = marked
  return <>{text.slice(0, start)}<span className="question-selected">{line}</span>{text.slice(start + line.length)}</>
}

// Most output follows the tail. A CLI menu can put the active choice many
// lines above its footer, especially after wrapping on a narrow phone.
export function followScreen(box: HTMLElement) {
  const choice = box.querySelector('.question-selected')
  if (!choice) {
    box.scrollTop = box.scrollHeight
    return
  }
  const line = choice.getBoundingClientRect()
  const space = Math.max(0, box.clientHeight - line.height)
  box.scrollTop += line.top - box.getBoundingClientRect().top - space / 2
}

// A question can be longer than either the composer panel or the dialog.
// Follow a single highlighted choice through a resize (including showModal).
// Without a choice, ordinary questions start at the top and live screens
// follow the terminal prompt at the bottom.
export function ChoiceBlock({ text, id, label, waiting }: {
  text: string
  id?: string
  label?: string
  waiting?: boolean
}) {
  const box = useRef<HTMLPreElement>(null)
  const live = waiting !== undefined
  useLayoutEffect(() => {
    const el = box.current!
    if (!live && !el.querySelector('.question-selected')) {
      el.scrollTop = 0
      return
    }
    const follow = () => followScreen(el)
    follow()
    const observer = new ResizeObserver(follow)
    observer.observe(el)
    return () => observer.disconnect()
  }, [text, live])
  return <pre ref={box} id={id} tabIndex={0} aria-label={label} aria-busy={waiting}><ChoiceText text={text} /></pre>
}

export function useLiveScreen(read?: ReadScreen, { paused = false, pinnedMenu = false, maxReadMs: limit = REFRESH_MS } = {}) {
  const maxReadMs = pinnedMenu ? 5000 : limit
  const [text, show] = useState<string>()
  const [view, setView] = useState<string>()
  const [codeEntry, setCodeEntry] = useState(false)
  const [waiting, wait] = useState(true)
  const validUntil = useRef(0)
  useLayoutEffect(() => {
    if (!read || paused) return
    let timer: number | undefined
    let expiry: number | undefined
    let closed = false
    const refresh = async () => {
      // Manual reads carry a single-use token that the desktop rechecks on
      // every write. Keep that view interactive during an ordinary poll.
      // Other confirmations, initial reads and post-write refreshes wait.
      if (expiry === undefined || Date.now() >= validUntil.current) {
        validUntil.current = 0
        wait(true)
      }
      const started = Date.now()
      const reply = await read().catch(() => undefined)
      if (closed) return
      // pane.read already limits the live viewport. A tall menu may have
      // its selected row near the top, far above the final 60 rows.
      const output = reply && !reply.error && Date.now() - started < maxReadMs
        ? reply.output?.trimEnd() : undefined
      clearTimeout(expiry)
      expiry = undefined
      // Menu submissions are revalidated on the PC against the original
      // view. Keep the last good preview through a short in-flight read.
      const keep = output && (pinnedMenu || reply?.manualView)
      validUntil.current = output ? Date.now() + (keep ? maxReadMs : REFRESH_MS) : 0
      if (keep) expiry = window.setTimeout(() => {
        validUntil.current = 0
        wait(true)
      }, maxReadMs)
      setView(output ? reply?.manualView : undefined)
      setCodeEntry(!!output && reply?.codeEntry === true)
      show(output || '')
      wait(false)
      timer = window.setTimeout(refresh, REFRESH_MS)
    }
    void refresh()
    return () => {
      closed = true
      validUntil.current = 0
      clearTimeout(timer)
      clearTimeout(expiry)
    }
  }, [read, paused, maxReadMs, pinnedMenu])
  return {
    text, view, waiting, codeEntry,
    ready: !read || (!!text && !waiting),
    current: () => !read || Date.now() < validUntil.current,
    content: read && (text === ''
      ? <p role="status">No current screen available. Retrying…</p>
      : <>
          {waiting && text && <small>Refreshing the screen…</small>}
          <ChoiceBlock label="Screen of this pane" waiting={waiting} text={text || 'Reading the screen…'} />
        </>),
  }
}
