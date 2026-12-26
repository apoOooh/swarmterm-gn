import { createContext, useContext, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpRight, Circle, Download, Highlighter, Minus, Pencil, Square, Trash2, Undo2, X } from 'lucide-react'
import { ANNOTATE_COLORS, addMark, addPoint, clearMarks, drawMark, emptyMarks, flattenSize,
  imagePerScreen, isFreehand, markedName, toImage, undoMark, type AnnotateTool, type Mark } from '../../src/lib/media-annotate'
import { ATTACHMENT_BYTES } from '../../src/remote/protocol'
import { useDialog } from './dialog'
import './annotate.css'

type Attach = (file: File, original?: File) => string | undefined
type Props = { blob: Blob; name: string; original?: File; done: () => void }
type Selection = Props & { trigger: HTMLButtonElement; origin?: string }
const Drawing = createContext<(input: Selection) => void>(() => {})

// Outlive preview URL revocation, gallery eviction and transient disconnects.
// A changed target may download a copy but can never receive the old draft.
export function DrawingScope({ children, origin, attach }: {
  children: ReactNode; origin?: string; attach?: Attach
}) {
  const [selection, select] = useState<Selection>()
  return <Drawing.Provider value={input => select({ ...input, origin })}>
    {children}
    {selection && createPortal(<Editor {...selection} close={() => select(undefined)}
      attach={origin && selection.origin === origin ? attach : undefined} />, document.body)}
  </Drawing.Provider>
}

export function DrawButton(props: Props) {
  const show = useContext(Drawing)
  return <button onClick={e => show({ ...props, trigger: e.currentTarget })} aria-haspopup="dialog">
    <Pencil size={16}/> Draw</button>
}

const tools = [
  ['pen', 'Pen', Pencil], ['marker', 'Highlighter', Highlighter], ['arrow', 'Arrow', ArrowUpRight],
  ['line', 'Line', Minus], ['rect', 'Rectangle', Square], ['ellipse', 'Ellipse', Circle],
] as const
const names = ['Red', 'Yellow', 'Green', 'Blue', 'White', 'Black']

async function renderCopy(image: HTMLImageElement, marks: Mark[], name: string, attach: boolean) {
  const natural = { width: image.naturalWidth, height: image.naturalHeight }
  const canvas = document.createElement('canvas')
  try {
    // Limit temporary GPU memory on phones. Retry only when the upload would exceed 8 MiB.
    for (const limit of [4096, 2560, 1600, 1024]) {
      const size = flattenSize(natural, limit)
      canvas.width = size.width
      canvas.height = size.height
      const ctx = canvas.getContext('2d')
      if (!ctx) break
      ctx.drawImage(image, 0, 0, size.width, size.height)
      ctx.scale(size.width / natural.width, size.height / natural.height)
      for (const mark of marks) drawMark(ctx, mark)
      const png = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
      if (png?.size && (!attach || png.size <= ATTACHMENT_BYTES))
        return new File([png], markedName(name), { type: 'image/png' })
    }
    throw Error()
  } finally { canvas.width = canvas.height = 0 }
}

function Editor({ blob, name, original, trigger, done, close, attach }: Selection & { attach?: Attach; close: () => void }) {
  const dialog = useDialog(trigger, 'button')
  const [src, display] = useState<string>()
  useLayoutEffect(() => {
    const url = URL.createObjectURL(blob)
    display(url)
    return () => URL.revokeObjectURL(url)
  }, [blob])
  const latest = useRef(attach)
  useLayoutEffect(() => { latest.current = attach }, [attach])
  const [tool, choose] = useState<AnnotateTool>('pen')
  const [color, select] = useState<string>(ANNOTATE_COLORS[0])
  const [width, resize] = useState(4)
  const [fill, toggle] = useState(false)
  const [history, change] = useState(emptyMarks)
  const [busy, lock] = useState(false)
  const [error, fail] = useState('')
  const [discard, ask] = useState(false)
  const [natural, measure] = useState({ width: 0, height: 0 })
  const image = useRef<HTMLImageElement>(null)
  const ink = useRef<HTMLCanvasElement>(null)
  const drag = useRef<{ id: number; mark: Mark } | undefined>(undefined)
  const [stroke, preview] = useState<Mark>()
  const marked = history.marks.length > 0

  // Keep Chromium from treating a quick stroke as a fling and consuming
  // the next toolbar tap to stop it. Drawing itself uses pointer events.
  useLayoutEffect(() => {
    const canvas = ink.current!
    const prevent = (event: TouchEvent) => { if (event.cancelable) event.preventDefault() }
    canvas.addEventListener('touchstart', prevent, { passive: false })
    return () => canvas.removeEventListener('touchstart', prevent)
  }, [])
  const repaint = useRef<() => void>(undefined)
  const drawing = useRef({ history, stroke })
  useLayoutEffect(() => {
    drawing.current = { history, stroke }
    repaint.current?.()
  }, [history, stroke])

  useLayoutEffect(() => {
    const canvas = ink.current!
    if (!natural.width) return
    function paint() {
      const rect = image.current!.getBoundingClientRect()
      const ratio = Math.min(window.devicePixelRatio || 1, 3)
      const w = Math.round(rect.width * ratio), h = Math.round(rect.height * ratio)
      if (!w || !h) return
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w
        canvas.height = h
      }
      canvas.style.width = rect.width + 'px'
      canvas.style.height = rect.height + 'px'
      const ctx = canvas.getContext('2d')
      if (!ctx) return fail('Drawing is unavailable on this device.')
      ctx.resetTransform()
      ctx.clearRect(0, 0, w, h)
      ctx.scale(w / natural.width, h / natural.height)
      const { history, stroke } = drawing.current
      for (const mark of history.marks) drawMark(ctx, mark)
      if (stroke) drawMark(ctx, stroke)
    }
    let frame = 0
    function schedule() {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; paint() })
    }
    repaint.current = schedule
    paint()
    const observer = new ResizeObserver(schedule)
    observer.observe(image.current!)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      repaint.current = undefined
    }
  }, [natural])

  function start(e: PointerEvent<HTMLCanvasElement>) {
    if (busy || discard || !natural.width || drag.current || !e.isPrimary || e.button !== 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const box = e.currentTarget.getBoundingClientRect()
    const p = toImage({ x: e.clientX, y: e.clientY }, box, natural)
    const mark = { tool, color, width: width * imagePerScreen(box, natural), fill, points: isFreehand(tool) ? [p] : [p, p] }
    drag.current = { id: e.pointerId, mark }
    preview(mark)
  }
  function cancel(id: number) {
    if (drag.current?.id !== id) return
    drag.current = undefined
    preview(undefined)
  }
  function move(e: PointerEvent<HTMLCanvasElement>) {
    const active = drag.current
    if (!active || active.id !== e.pointerId) return
    const box = e.currentTarget.getBoundingClientRect()
    const p = toImage({ x: e.clientX, y: e.clientY }, box, natural)
    const { mark } = active
    const points = isFreehand(mark.tool) ? addPoint(mark.points, p, imagePerScreen(box, natural)) : [mark.points[0], p]
    const next = { ...mark, points }
    if (e.type === 'pointerup') {
      change(state => addMark(state, next))
      cancel(e.pointerId)
    } else {
      active.mark = next
      preview(next)
    }
  }
  function exit() {
    if (!busy) marked ? ask(!discard) : close()
  }
  async function save(toDraft: boolean) {
    lock(true)
    fail('')
    try {
      const file = await renderCopy(image.current!, history.marks, name, toDraft)
      if (!dialog.current?.open) return
      if (toDraft) {
        if (!latest.current) return fail('Return to a regular message to attach. You can still download the copy.')
        const problem = latest.current(file, original)
        if (problem) return fail(problem)
        close()
        if (trigger.isConnected) done()
      } else {
        const a = document.createElement('a')
        a.href = URL.createObjectURL(file)
        a.download = file.name
        a.click()
        setTimeout(() => URL.revokeObjectURL(a.href), 60000)
      }
    } catch { fail('Could not create the marked copy. Try a smaller image.') }
    finally { lock(false) }
  }
  const disabled = busy || !!stroke || discard
  return <dialog className="draw-editor" ref={dialog} aria-label="Annotate image"
    onCancel={e => { e.preventDefault(); e.stopPropagation(); exit() }}
    onKeyDown={e => e.stopPropagation()} onTouchStart={e => e.stopPropagation()} onTouchEnd={e => e.stopPropagation()}>
    <header>
      <button aria-label="Cancel drawing" disabled={busy} onClick={exit}><X /></button>
      <button aria-label="Undo" disabled={disabled || !history.past.length} onClick={() => change(undoMark)}><Undo2 /></button>
      <button aria-label="Clear drawing" disabled={disabled || !marked} onClick={() => change(clearMarks)}><Trash2 /></button>
      <button aria-label="Download marked copy" disabled={disabled || !marked} onClick={() => void save(false)}><Download /></button>
      <button className="draw-apply" disabled={disabled || !marked || !attach} onClick={() => void save(true)}>
        {busy ? 'Saving…' : original ? 'Apply' : 'Attach'}
      </button>
    </header>
    <div className="draw-stage">
      <img ref={image} alt={name} draggable={false} src={src}
        onLoad={({ currentTarget: img }) => measure({ width: img.naturalWidth, height: img.naturalHeight })}
        onError={() => fail('Cannot open this image.')} />
      <canvas ref={ink} aria-label="Draw on image" onPointerDown={start} onPointerMove={move}
        onPointerUp={move} onPointerCancel={e => cancel(e.pointerId)} onLostPointerCapture={e => cancel(e.pointerId)}
        onContextMenu={e => e.preventDefault()} />
      {(error || !attach) && <p role="status">{error || 'Download available. Return to this chat to attach.'}</p>}
      {discard && <div className="draw-discard"><strong>Discard drawing?</strong>
        <button onClick={() => ask(false)}>Keep editing</button><button onClick={close}>Discard</button>
      </div>}
    </div>
    <fieldset disabled={disabled} aria-label="Drawing tools">
      <div>{tools.map(([key, title, Icon]) =>
        <button key={key} aria-label={title} aria-pressed={tool === key} onClick={() => choose(key)}><Icon /></button>)}</div>
      <div>{ANNOTATE_COLORS.map((value, i) =>
        <button key={value} aria-label={names[i]} aria-pressed={color === value} onClick={() => select(value)}>
          <span style={{ backgroundColor: value }} /></button>)}</div>
      <label><span>Width {width}</span><input aria-label="Stroke width" type="range" min="1" max="30" value={width}
        onChange={e => resize(+e.target.value)} />
        {(tool === 'rect' || tool === 'ellipse') && <button aria-pressed={fill} onClick={e => { e.preventDefault(); toggle(!fill) }}>Fill</button>}
      </label>
    </fieldset>
  </dialog>
}
