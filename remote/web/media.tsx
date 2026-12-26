import { DrawButton } from './annotate'
import { FileScope } from './file-preview'
import { trail, type Route } from './navigation'
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Touch } from 'react'
import { ChevronLeft, ChevronRight, Film, Image as Picture, Images, Minimize, X, ZoomIn } from 'lucide-react'
import { MEDIA_PER_PANE, type MediaRef, type Pane } from '../../src/remote/protocol'
import type { Client } from './client'
import type { History } from './history'
import { previewReason, readMedia } from './media-read'
import { hasThumbnail, stamp, thumbnails } from './media-thumbnails'
import './media.css'

function items(pane: Pane) {
  if (pane.status === 'saved' || !pane.generation || !Array.isArray(pane.media)) return []
  const list = pane.media.slice(0, MEDIA_PER_PANE)
  return list.filter((m) => m && typeof m.id === 'string' && m.id &&
    typeof m.name === 'string' && m.name && m.name.length <= 96 && !/[\\/:\p{Cc}\p{Cf}]/u.test(m.name) &&
    (m.kind === 'image' || m.kind === 'video') && Number.isSafeInteger(m.shownAt) &&
    list.filter((other) => other?.id === m.id).length === 1)
}

export function useMediaSeen() {
  const [seen, setSeen] = useState<string[]>([])
  function key(workspace: string, pane: Pane, item: MediaRef) {
    return JSON.stringify([workspace, pane.id, pane.generation, stamp(item)])
  }
  function viewed(workspace: string, pane: Pane, item: MediaRef) {
    return seen.includes(key(workspace, pane, item))
  }
  function mark(workspace: string, pane: Pane, item: MediaRef) {
    const id = key(workspace, pane, item)
    setSeen((prev) => prev.includes(id) ? prev : [...prev.slice(-511), id])
  }
  function unread(workspace: string, pane: Pane) {
    return items(pane).filter((m) => !viewed(workspace, pane, m)).length
  }
  return { viewed, mark, unread }
}

const Gallery = createContext<{
  list: MediaRef[]
  inline: Map<string, MediaRef>
  queue: ReturnType<typeof thumbnails>
  opened: boolean
  foreground: boolean
  count: number
  open: (item?: MediaRef) => void
} | null>(null)

export function MediaButton() {
  const gallery = useContext(Gallery)
  if (!gallery) return null
  const { count, list, open } = gallery
  return (
    <button className="media-open" aria-haspopup="dialog" aria-live="polite"
      aria-label={`Open media, ${count} new of ${list.length}`} onClick={() => open()}>
      <Images size={17} aria-hidden="true" />
      Media <span data-new={!!count}>{count ? count + ' new' : list.length}</span>
    </button>
  )
}

export function MediaLink({ name, id, children }: { name?: string; id?: string; children: ReactNode }) {
  const gallery = useContext(Gallery)
  const exact = id && gallery && (gallery.list.find(m => m.id === id) ?? gallery.inline.get(id))
  const matches = exact ? [exact] : gallery?.list.filter((item) => id ? item.id === id : item.name === name)
  if (!gallery || matches?.length !== 1) return <>{children}</>
  return <button className="media-reference" aria-haspopup="dialog" aria-description={'Preview ' + matches[0].name}
    onClick={() => gallery.open(matches[0])}>{children}</button>
}

export function MediaPreview({ name, id }: { name?: string; id?: string }) {
  const gallery = useContext(Gallery)
  const exact = id && gallery && (gallery.list.find(m => m.id === id) ?? gallery.inline.get(id))
  const matches = exact ? [exact] : gallery?.list.filter(item => id ? item.id === id : item.name === name)
  if (matches?.length !== 1) return null
  return <Tile key={stamp(matches[0])} item={matches[0]}><bdi>{matches[0].name}</bdi></Tile>
}

function Tile({ item, children, fresh, restore }: {
  item: MediaRef; children?: ReactNode; fresh?: boolean; restore?: boolean
}) {
  const { queue, opened, foreground, open } = useContext(Gallery)!
  const inline = fresh === undefined
  const button = useRef<HTMLButtonElement>(null)
  const source = useRef(item)
  const [visible, setVisible] = useState(false)
  const [url, display] = useState('')
  const [failed, fail] = useState(false)
  const [reason, explain] = useState<string>()
  const [attempt, retry] = useState(0)
  useLayoutEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting))
    observer.observe(button.current!)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    if (restore) button.current?.focus()
  }, [restore])
  const active = hasThumbnail(item) && foreground && visible && inline !== opened
  useLayoutEffect(() => {
    if (!active) return
    let url = ''
    fail(false)
    const stop = queue.subscribe(source.current, (result, problem) => {
      explain(problem)
      if (!result) return fail(true)
      url = URL.createObjectURL(result)
      display(url)
    })
    return () => {
      stop?.()
      if (url) URL.revokeObjectURL(url)
      display('')
    }
  }, [active, queue, attempt])
  const Icon = item.kind === 'video' ? Film : Picture
  return (
    <span className={inline ? 'media-inline' : 'media-tile'}>
      <button ref={button} className={inline ? 'media-link' : 'media-card'} aria-haspopup="dialog"
        aria-label={inline ? undefined : item.name}
        aria-description={inline ? 'Preview ' + item.name : fresh ? 'New' : 'Viewed'}
        onClick={() => open(item)}>
        <span className="media-thumb" aria-hidden="true">
          {url && <img src={url} alt="" onError={() => fail(true)} />}
          {(!url || item.kind === 'video') && <Icon size={20} />}
          {fresh && <strong>New</strong>}
        </span>
        {inline ? children : <bdi title={item.name}>{item.name}</bdi>}
      </button>
      {failed && inline && <span role="status">{reason ?? 'Preview failed to load. Try again or open the full image.'}</span>}
      {failed && <button className="media-retry" aria-label={'Retry preview of ' + item.name}
        onClick={() => { retry(attempt + 1); button.current?.focus() }}>Retry</button>}
    </span>
  )
}

type Props = {
  restored?: Route
  sections: History['sections']
  client: Client
  workspace: string
  pane: Pane
  seen: ReturnType<typeof useMediaSeen>
  children: ReactNode
}

export function MediaScope({ client, workspace, pane, seen, children, restored, sections }: Props) {
  const list = items(pane)
  // Transcript handles live with loaded pages, not the 12 most recent gallery entries.
  // Never use a basename to resolve one, including when a different chat has the same file.
  const inline = useMemo(() => {
    const refs = new Map<string, MediaRef>()
    if (pane.generation && pane.status !== 'saved') {
      for (const section of sections) for (const message of section.messages) {
        for (const { id, item } of message.media ?? []) {
          if (item?.inline && item.id === id && id && item.name && Number.isSafeInteger(item.shownAt))
            refs.set(id, item)
        }
      }
    }
    return refs
  }, [sections, pane.generation, pane.status])
  const [opened, show] = useState(false)
  const [selected, select] = useState<string>()
  const item = selected ? list.find(m => stamp(m) === selected) ?? [...inline.values()].find(m => stamp(m) === selected) : undefined
  const [foreground, setForeground] = useState(!document.hidden)
  const queue = useMemo(() => thumbnails(client, workspace, pane.id, pane.generation ?? ''),
    [client, workspace, pane.id, pane.generation])
  useLayoutEffect(() => queue.prune([...list, ...inline.values()]), [queue, list, inline])
  useLayoutEffect(() => {
    const changed = () => setForeground(!document.hidden)
    document.addEventListener('visibilitychange', changed)
    return () => document.removeEventListener('visibilitychange', changed)
  }, [])
  const [restore, setRestore] = useState<string>()
  const dialog = useRef<HTMLDialogElement>(null)
  const visible = opened && (!selected || !!item || !!list.length)
  useLayoutEffect(() => {
    if (!item && selected) select(undefined)
    if (!visible && opened) show(false)
  }, [visible, opened, item, selected])
  useLayoutEffect(() => {
    if (!visible) return
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [visible])
  useLayoutEffect(() => {
    if (!restored) return
    const media = restored.media
    select(media || undefined)
    show(media !== undefined)
  }, [restored])
  function close() {
    if (trail.current.media === undefined || !trail.back(item && trail.previous?.media === '' ? 2 : 1)) show(false)
  }
  function all() {
    if (trail.previous?.media === '' && trail.back()) return
    trail.visit({ ...trail.current, media: '' }, true)
    select(undefined)
  }
  function open(m?: MediaRef) {
    trail.visit({ ...trail.current, media: m ? stamp(m) : '' }, !!item)
    setRestore(m && stamp(m))
    select(m && stamp(m))
    show(true)
  }
  const index = item ? list.indexOf(item) : -1
  function move(step: number) {
    if (index >= 0 && list.length > 1) open(list[(index + list.length + step) % list.length])
  }
  return (
    <Gallery.Provider value={{ list, inline, queue, opened, foreground, count: seen.unread(workspace, pane), open }}>
      <FileScope>{children}</FileScope>
      {visible && (
        <dialog ref={dialog} className="media-dialog" aria-label="Session media"
          onKeyDown={(event) => {
            if (!item || event.target instanceof HTMLVideoElement || event.altKey || event.ctrlKey ||
                event.metaKey || dialog.current?.querySelector('[data-actual="true"]')) return
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              event.preventDefault()
              move(event.key === 'ArrowLeft' ? -1 : 1)
            }
          }}
          onCancel={(event) => { event.preventDefault(); close() }}>
          <div className="media-heading">
            {item?.inline ? <h2>Chat attachment</h2> : item ? (
              <div className="media-nav">
                <button aria-label="Previous media" disabled={list.length < 2}
                  onClick={() => move(-1)}><ChevronLeft /></button>
                <span aria-live="polite">{index + 1} / {list.length}</span>
                <button aria-label="Next media" disabled={list.length < 2}
                  onClick={() => move(1)}><ChevronRight /></button>
              </div>
            ) : <h2>Session media</h2>}
            <button aria-label="Close media" onClick={close}><X size={20} /></button>
          </div>
          {item && pane.generation ? (
            <Preview key={selected} client={client} workspace={workspace} paneId={pane.id}
              done={close} generation={pane.generation} item={item} foreground={foreground} move={move} back={all}
              viewed={() => { if (!item.inline) seen.mark(workspace, pane, item) }} />
          ) : (
            <div className="media-list">
              {!list.length && <div className="media-empty" role="status">
                <Images size={26} aria-hidden="true" />
                <strong>No media yet</strong>
                <p>Ask the agent to link an image in this workspace and put its full path on a separate line in the reply.</p>
              </div>}
              {list.map((m) => (
                <Tile key={stamp(m)} item={m} fresh={!seen.viewed(workspace, pane, m)} restore={stamp(m) === restore} />
              ))}
            </div>
          )}
        </dialog>
      )}
    </Gallery.Provider>
  )
}

function Preview({ client, workspace, paneId, generation, item, viewed, back, move, foreground, done }: {
  client: Client; workspace: string; paneId: string; generation: string
  foreground: boolean
  done: () => void
  move: (step: number) => void
  item: MediaRef; viewed: () => void; back: () => void
}) {
  const touch = useRef<Touch | undefined>(undefined)
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!root.current?.closest('dialog')?.contains(document.activeElement)) root.current?.focus()
  }, [])
  const { queue } = useContext(Gallery)!
  const [actual, setActual] = useState(false)
  const frame = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (actual) frame.current?.focus({ preventScroll: true })
  }, [actual])
  const [attempt, retry] = useState(0)
  const [progress, update] = useState(0)
  const [url, display] = useState('')
  const original = useRef<Blob>(undefined)
  const [failed, fail] = useState(false)
  const [reason, explain] = useState<string>()
  // The parent keys this component by the complete media stamp and session.
  // Polling replaces inventory objects even when the file has not changed.
  const source = useRef(item)
  const video = useRef<HTMLVideoElement>(null)
  useLayoutEffect(() => {
    const player = video.current
    if (!player) return
    return () => {
      player.pause()
      player.removeAttribute('src')
      player.load()
    }
  }, [url, failed])
  const active = !failed && (foreground || !!url)
  useLayoutEffect(() => {
    if (!active) return
    const controller = new AbortController()
    const { signal } = controller
    let blob = ''
    update(0)
    display('')
    const cached = !attempt && queue.original(source.current)
    const read = cached ? Promise.resolve(cached)
      : readMedia(client, { workspaceId: workspace, paneId, generation }, source.current, signal, update)
    void read
      .then((data) => {
        if (signal.aborted) return
        original.current = data
        blob = URL.createObjectURL(data)
        display(blob)
      })
      .catch(error => { if (!signal.aborted) { explain(previewReason(error)); fail(true) } })
    return () => {
      controller.abort()
      if (blob) URL.revokeObjectURL(blob)
    }
  }, [client, workspace, paneId, generation, attempt, active, queue])
  return (
    <div className="media-preview" ref={root} tabIndex={-1}
      onTouchStart={(event) => {
        const first = event.touches[0]
        const video = event.target instanceof HTMLVideoElement ? event.target : null
        touch.current = !actual && event.touches.length === 1 &&
          (!video || first.clientY < video.getBoundingClientRect().bottom - 52) ? first : undefined
      }}
      onTouchCancel={() => { touch.current = undefined }}
      onTouchEnd={(event) => {
        const start = touch.current
        touch.current = undefined
        if (!start || actual) return
        const end = event.changedTouches[0]
        const dx = end.clientX - start.clientX
        if (Math.abs(dx) >= 48 && Math.abs(dx) > 2 * Math.abs(end.clientY - start.clientY)) move(dx < 0 ? 1 : -1)
      }}>
      <bdi>{item.name}</bdi>
      {failed ? (
        <>
          <p role="alert">{reason ?? 'Unable to preview this file. It may have changed or use an unsupported format.'}</p>
          <button onClick={() => { fail(false); explain(undefined); retry(attempt + 1) }}>Retry</button>
        </>
      ) : !url ? (
        <progress aria-label="Loading media" value={progress} />
      ) : item.kind === 'image' ? (
        <div className="media-frame" ref={frame} data-actual={actual}
          role="region" aria-label="Image preview" tabIndex={actual ? 0 : -1}>
          <img src={url} alt={item.name} onLoad={viewed} onError={() => { setActual(false); fail(true) }} />
        </div>
      ) : (
        <video ref={video} src={url} aria-label={item.name} controls playsInline preload="metadata" onLoadedMetadata={viewed} onError={() => fail(true)} />
      )}
      <div className="media-tools">
        <button onClick={back}>{url || failed ? 'All media' : 'Cancel'}</button>
        {url && !failed && item.kind === 'image' && original.current && <DrawButton blob={original.current} name={item.name} done={done} />}
        {url && !failed && item.kind === 'image' && (
          <button onClick={() => setActual(!actual)}>
            {actual ? <Minimize size={17} aria-hidden="true" /> : <ZoomIn size={17} aria-hidden="true" />}
            {actual ? 'Fit image' : 'Actual size'}
          </button>
        )}
      </div>
    </div>
  )
}
