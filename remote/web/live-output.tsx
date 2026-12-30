import { useLayoutEffect, useRef, useState } from 'react'
import type { Response } from '../../src/remote/protocol'
import type { MenuInput } from './cli'
import { ChoiceText, followScreen } from './live-screen'

export type Reading = { frozen: string; history: string[]; marker?: number; top: number }
type Props = {
  bookmark: { current?: Reading }
  setReading: (reading: boolean) => void
  output: string
  menu: boolean
  boundary?: number
  read: (offset: number) => Promise<Response>
  pages?: boolean
  disabled: boolean
  press: (input: MenuInput, trigger: HTMLButtonElement, done?: () => void) => void
}

export function LiveOutput({ bookmark, setReading, output, menu, boundary, read, pages, disabled, press }: Props) {
  const box = useRef<HTMLDivElement>(null)
  const followed = useRef(0)
  const [frozen, freeze] = useState(bookmark.current?.frozen)
  const [history, setHistory] = useState<string[]>(bookmark.current?.history ?? [])
  const [marker, setOffset] = useState(bookmark.current?.marker)
  const [error, fail] = useState(false)
  const [pending, setPending] = useState(false)
  const request = useRef<symbol>(undefined)
  const swipe = useRef<number>(undefined)
  const prepend = useRef<number>(undefined)
  const reading = frozen !== undefined
  const offset = reading ? marker : boundary

  useLayoutEffect(() => {
    if (box.current && bookmark.current) box.current.scrollTop = bookmark.current.top
  }, [bookmark])
  useLayoutEffect(() => {
    const el = box.current!
    return () => {
      bookmark.current = frozen === undefined ? undefined : { frozen, history, marker, top: el.scrollTop }
    }
  }, [bookmark, frozen, history, marker])

  useLayoutEffect(() => {
    setReading(reading)
    return () => setReading(false)
  }, [reading, setReading])

  function latest() {
    request.current = undefined
    prepend.current = undefined
    setPending(false)
    freeze(undefined)
    setHistory([])
    setOffset(undefined)
    fail(false)
  }

  useLayoutEffect(() => {
    const el = box.current!
    const follow = () => {
      // Focusing Earlier can resize the short transcript before the scroll
      // event pauses it. Do not pull that focused button back off screen.
      if (reading || el.querySelector('.earlier:focus')) return
      followScreen(el)
      // Following the selected row must not enter scrollback and lock keys.
      followed.current = el.scrollTop
    }
    follow()
    const observer = new ResizeObserver(follow)
    observer.observe(el)
    return () => observer.disconnect()
  }, [reading, output, menu])

  useLayoutEffect(() => {
    const el = box.current!
    if (prepend.current !== undefined) {
      el.scrollTop = Math.min(el.scrollTop + el.scrollHeight - prepend.current, el.scrollHeight - el.clientHeight - 48)
      prepend.current = undefined
    }
  }, [history])

  async function earlier() {
    if (error || offset === undefined || request.current) return
    const id = request.current = Symbol()
    freeze(frozen ?? output)
    setPending(true)
    const page = await read(offset).catch(() => undefined)
    if (request.current !== id || !box.current) return
    request.current = undefined
    setPending(false)
    if (page?.scrollback === undefined) {
      fail(true)
      return
    }
    setOffset(page.olderOutput)
    if (page.scrollback) {
      // Preserve the reader's row even if they moved during the fetch.
      prepend.current = box.current.scrollHeight
      setHistory(old => [page.scrollback!, ...old])
    }
  }

  return (
    <>
      <div className="thread" ref={box}
        onWheel={e => {
          if (e.deltaY < 0 && e.currentTarget.scrollTop <= 0) void earlier()
        }}
        onTouchStart={e => {
          swipe.current = e.touches.length === 1 ? e.touches[0].clientY : undefined
        }}
        onTouchMove={e => {
          if (e.touches.length !== 1) swipe.current = undefined
          if (swipe.current !== undefined && e.touches[0].clientY - swipe.current > 24 && e.currentTarget.scrollTop <= 0) {
            swipe.current = undefined
            void earlier()
          }
        }}
        onScroll={e => {
          const el = e.currentTarget
          const gap = el.scrollHeight - el.scrollTop - el.clientHeight
          if (!reading && gap > 8 && Math.abs(el.scrollTop - followed.current) > 1) { setOffset(boundary); freeze(output) }
          if (reading && !pending && gap <= 1 && el.scrollTop > 0) latest()
        }}>
        {(boundary || reading) && <button className="earlier" disabled={pending || error || offset === undefined} onClick={earlier}>
          {error ? 'History unavailable. Return to Latest.' : pending ? 'Loading…'
            : offset === undefined ? 'Start of terminal history' : 'Earlier output'}
        </button>}
        {history.map((text, i) => <pre className="output" key={history.length - i}>{text}</pre>)}
        <pre className="output">{frozen ?? (menu && output ? <ChoiceText text={output} /> : output || 'Waiting for output…')}</pre>
      </div>
      {(reading || pages) && (
        <div className="dialog-pages" role="group" aria-label="Scroll output">
          {reading && <button className="latest" aria-label="↓ Latest" onClick={latest}>Paused · ↓ Latest</button>}
          {pages && (!reading || frozen === output) && (['pageUp', 'pageDown'] as const).map(key => (
            <button key={key} disabled={disabled} onClick={e => {
              latest()
              press({ key }, e.currentTarget)
            }}>{key === 'pageUp' ? 'Page up' : 'Page down'}</button>
          ))}
        </div>
      )}
    </>
  )
}
