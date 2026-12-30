import { createContext, useContext, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpRight, Circle, Download, Hand, Plus, Highlighter, Minus, Pencil, Square, Trash2, Undo2, X } from 'lucide-react'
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
  // Escape can disable the focused drawing tool. Keep the safe choice
  // focused during confirmation and return to Cancel when it closes.
  useLayoutEffect(() => {
    dialog.current?.querySelector<HTMLButtonElement>(discard ? '.draw-discard button' : 'header button')
      ?.focus({ preventScroll: true })
  }, [dialog, discard])
  const [natural, measure] = useState({ width: 0, height: 0 })
  const image = useRef<HTMLImageElement>(null)
  const ink = useRef<HTMLCanvasElement>(null)
  const drag = useRef<{ id: number; mark: Mark } | undefined>(undefined)
  const [stroke, preview] = useState<Mark>()
  const marked = history.marks.length > 0

  const stage = useRef<HTMLDivElement>(null)
  const pointers = useRef(new Map<number, { x: number; y: number }>())
  const [pan, hand] = useState(false)
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 })
  const liveView = useRef(view)
  function transform(scale: number, x: number, y: number) {
    const area = stage.current!, photo = image.current!
    const bound = (n: number, max: number) => Math.sign(n) * Math.min(Math.abs(n), Math.max(0, max))
    const next = {
      scale,
      x: bound(x, (photo.clientWidth * scale - area.clientWidth) / 2),
      y: bound(y, (photo.clientHeight * scale - area.clientHeight) / 2),
    }
    liveView.current = next
    setView(next)
    if (scale === 1) hand(false)
  }
  function zoom(factor: number, fromX = 0, fromY = 0, toX = 0, toY = 0) {
    const v = liveView.current
    const scale = Math.max(1, Math.min(8, v.scale * factor))
    transform(scale, toX + (v.x - fromX) * scale / v.scale, toY + (v.y - fromY) * scale / v.scale)
  }
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => zoom(1))
    observer.observe(stage.current!)
    observer.observe(image.current!)
    return () => observer.disconnect()
  }, [])

  // Keep Chromium from treating a quick stroke as a fling and consuming
  // the next toolbar tap to stop it. Drawing itself uses pointer events.
  useLayoutEffect(() => {
    const canvas = stage.current!
    const prevent = (event: TouchEvent) => {
      if (event.target instanceof Element && event.target.closest('button')) return
      if (event.cancelable) event.preventDefault()
    }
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
      const rect = { width: image.current!.clientWidth, height: image.current!.clientHeight }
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

  function start(e: PointerEvent<HTMLDivElement>) {
    if (busy || discard || !natural.width || e.button !== 0) return
    const touches = pointers.current
    e.currentTarget.setPointerCapture(e.pointerId)
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY })
    // Only commit a single-pointer stroke on lift. A second contact converts
    // this entire gesture to navigation, including the last finger to lift.
    if (touches.size > 1) {
      if (drag.current) cancel(drag.current.id)
      return
    }
    if (pan || e.target !== ink.current) return
    const box = ink.current!.getBoundingClientRect()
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
  function release(id: number) {
    pointers.current.delete(id)
    cancel(id)
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const touches = pointers.current
    const prior = touches.get(e.pointerId)
    if (!prior) return
    const other = [...touches].find(([id]) => id !== e.pointerId)?.[1]
    const nextPoint = { x: e.clientX, y: e.clientY }
    touches.set(e.pointerId, nextPoint)
    const active = drag.current
    if (e.type === 'pointerup') touches.delete(e.pointerId)
    if (other && touches.size === 2 && e.type === 'pointermove') {
      const area = e.currentTarget.getBoundingClientRect()
      const x = area.left + area.width / 2, y = area.top + area.height / 2
      const old = Math.hypot(prior.x - other.x, prior.y - other.y)
      const dist = Math.hypot(e.clientX - other.x, e.clientY - other.y)
      if (old > 1 && dist > 1) zoom(dist / old,
        (prior.x + other.x) / 2 - x, (prior.y + other.y) / 2 - y,
        (e.clientX + other.x) / 2 - x, (e.clientY + other.y) / 2 - y)
      return
    }
    if (!active || active.id !== e.pointerId) {
      if (!other && e.type === 'pointermove' && pan) zoom(1, 0, 0, e.clientX - prior.x, e.clientY - prior.y)
      return
    }
    const box = ink.current!.getBoundingClientRect()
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
    onKeyDown={e => {
      e.stopPropagation()
      // Repeated native dialog cancellation in WebKit can close the editor
      // despite a pending discard review. Handle keyboard Escape directly.
      if (e.key === 'Escape') {
        e.preventDefault()
        if (!e.repeat) exit()
      }
    }} onTouchStart={e => e.stopPropagation()} onTouchEnd={e => e.stopPropagation()}>
    <header>
      <button aria-label="Cancel drawing" disabled={busy} onClick={exit}><X /></button>
      <button aria-label="Undo" disabled={disabled || !history.past.length} onClick={() => change(undoMark)}><Undo2 /></button>
      <button aria-label="Clear drawing" disabled={disabled || !marked} onClick={() => change(clearMarks)}><Trash2 /></button>
      <button aria-label="Download marked copy" disabled={disabled || !marked} onClick={() => void save(false)}><Download /></button>
      <button className="draw-apply" disabled={disabled || !marked || !attach} onClick={() => void save(true)}>
        {busy ? 'Saving…' : original ? 'Apply' : 'Attach'}
      </button>
    </header>
    <div className="draw-stage" ref={stage} onPointerDown={start} onPointerMove={move}
      onPointerUp={move} onPointerCancel={e => release(e.pointerId)}
      onLostPointerCapture={e => { if (e.target === e.currentTarget) release(e.pointerId) }}>
      <div className="draw-plane" style={{ transform: 'translate(' + view.x + 'px, ' + view.y + 'px) scale(' + view.scale + ')' }}>
      <img ref={image} alt={name} draggable={false} src={src}
        onLoad={({ currentTarget: img }) => measure({ width: img.naturalWidth, height: img.naturalHeight })}
        onError={() => fail('Cannot open this image.')} />
      <canvas ref={ink} aria-label="Draw on image" data-pan={pan} onContextMenu={e => e.preventDefault()} />
      </div>
      {(error || !attach) && <p role="status">{error || 'Download available. Return to this chat to attach.'}</p>}
      {discard && <div className="draw-discard"><strong>Discard drawing?</strong>
        <button onClick={() => ask(false)}>Keep editing</button><button onClick={close}>Discard</button>
      </div>}
    </div>
    <fieldset disabled={disabled} aria-label="Drawing tools">
      <div className="draw-zoom">
        <button aria-label="Zoom out" disabled={view.scale <= 1} onClick={() => zoom(1 / 1.5)}><Minus /></button>
        <button aria-label="Fit drawing" onClick={() => zoom(0)}>{Math.round(view.scale * 100)}%</button>
        <button aria-label="Zoom in" disabled={view.scale >= 8} onClick={() => zoom(1.5)}><Plus /></button>
        <button aria-label="Pan image" disabled={view.scale <= 1} aria-pressed={pan} onClick={() => hand(!pan)}><Hand /></button>
      </div>
      <div>{tools.map(([key, title, Icon]) =>
        <button key={key} aria-label={title} aria-pressed={!pan && tool === key} onClick={() => { hand(false); choose(key) }}><Icon /></button>)}</div>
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
