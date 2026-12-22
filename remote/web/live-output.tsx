import { useLayoutEffect, useRef, useState } from 'react'
import type { Response } from '../../src/remote/protocol'
import type { MenuInput } from './cli'

type Props = {
  setReading: (reading: boolean) => void
  output: string
  read: (offset: number) => Promise<Response>
  pages?: boolean
  disabled: boolean
  press: (input: MenuInput, trigger: HTMLButtonElement, done?: () => void) => void
}

export function LiveOutput({ setReading, output, read, pages, disabled, press }: Props) {
  const box = useRef<HTMLDivElement>(null)
  const [frozen, freeze] = useState<string>()
  const [history, setHistory] = useState<string[]>([])
  const [offset, setOffset] = useState<number | undefined>(0)
  const [error, fail] = useState(false)
  const [pending, setPending] = useState(false)
  const request = useRef<symbol>(undefined)
  const prepend = useRef<number>(undefined)
  const reading = frozen !== undefined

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
    setOffset(0)
    fail(false)
  }

  useLayoutEffect(() => {
    const el = box.current!
    const follow = () => { if (!reading) el.scrollTop = el.scrollHeight }
    follow()
    const observer = new ResizeObserver(follow)
    observer.observe(el)
    return () => observer.disconnect()
  }, [reading, output])

  useLayoutEffect(() => {
    const el = box.current!
    if (prepend.current !== undefined) {
      el.scrollTop = Math.min(el.scrollTop + el.scrollHeight - prepend.current, el.scrollHeight - el.clientHeight - 48)
      prepend.current = undefined
    }
  }, [history])

  async function earlier() {
    if (offset === undefined || request.current) return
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
      <div className="thread" ref={box} onScroll={e => {
        const el = e.currentTarget
        const gap = el.scrollHeight - el.scrollTop - el.clientHeight
        if (!reading && gap > 8) freeze(output)
        if (reading && !pending && gap <= 1 && el.scrollTop > 0) latest()
      }}>
        <button className="earlier" disabled={pending || error || offset === undefined} onClick={earlier}>
          {error ? 'History unavailable. Return to Latest.' : pending ? 'Loading…'
            : offset === undefined ? 'Start of terminal history' : 'Earlier output'}
        </button>
        {history.map((text, i) => <pre className="output" key={history.length - i}>{text}</pre>)}
        <pre className="output">{frozen ?? (output || 'Waiting for output…')}</pre>
      </div>
      {reading ? (
        <button className="latest" onClick={latest}>↓ Latest</button>
      ) : pages && (
        <div className="dialog-pages" role="group" aria-label="Scroll CLI dialog">
          <button disabled={disabled} onClick={e => press({ key: 'pageUp' }, e.currentTarget)}>Page up</button>
          <button disabled={disabled} onClick={e => press({ key: 'pageDown' }, e.currentTarget)}>Page down</button>
        </div>
      )}
    </>
  )
}
