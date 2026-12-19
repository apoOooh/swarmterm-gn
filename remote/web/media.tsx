import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Film, Image, Images, Minimize, X, ZoomIn } from 'lucide-react'
import { MEDIA_PER_PANE, type MediaRef, type Pane } from '../../src/remote/protocol'
import type { Client } from './client'
import { readMedia } from './media-read'
import './media.css'

function items(pane: Pane) {
  if (pane.status === 'saved' || !pane.generation || !Array.isArray(pane.media)) return []
  const list = pane.media.slice(0, MEDIA_PER_PANE)
  return list.filter((m) => m && typeof m.id === 'string' && m.id &&
    typeof m.name === 'string' && m.name && m.name.length <= 96 && !/[\\/:\p{Cc}\p{Cf}]/u.test(m.name) &&
    (m.kind === 'image' || m.kind === 'video') && Number.isSafeInteger(m.shownAt) &&
    list.filter((other) => other?.id === m.id).length === 1)
}

function stamp(m: MediaRef) {
  return JSON.stringify([m.id, m.name, m.kind, m.shownAt, m.bytes])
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

export function MediaLink({ name, children }: { name: string; children: ReactNode }) {
  const gallery = useContext(Gallery)
  const matches = gallery?.list.filter((item) => item.name === name)
  if (!gallery || matches?.length !== 1) return <>{children}</>
  return (
    <button className="media-link" aria-haspopup="dialog" aria-description={'Preview ' + name}
      onClick={() => gallery.open(matches[0])}>
      <Images size={16} aria-hidden="true" />{children}
    </button>
  )
}

type Props = {
  client: Client
  workspace: string
  pane: Pane
  seen: ReturnType<typeof useMediaSeen>
  children: ReactNode
}

export function MediaScope({ client, workspace, pane, seen, children }: Props) {
  const list = items(pane)
  const [opened, show] = useState(false)
  const [selected, select] = useState<string>()
  const item = list.find((m) => stamp(m) === selected)
  const dialog = useRef<HTMLDialogElement>(null)
  const visible = opened && !!list.length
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
  function open(m?: MediaRef) {
    select(m && stamp(m))
    show(true)
  }
  return (
    <Gallery.Provider value={list.length ? { list, count: seen.unread(workspace, pane), open } : null}>
      {children}
      {visible && (
        <dialog ref={dialog} className="media-dialog" aria-label="Session media"
          onCancel={(event) => { event.preventDefault(); show(false) }}>
          <div className="media-heading">
            <h2>Session media</h2>
            <button aria-label="Close media" onClick={() => show(false)}><X size={20} /></button>
          </div>
          {item && pane.generation ? (
            <Preview key={selected} client={client} workspace={workspace} paneId={pane.id}
              generation={pane.generation} item={item} back={() => select(undefined)}
              viewed={() => seen.mark(workspace, pane, item)} />
          ) : (
            <div className="media-list">
              {list.map((m) => {
                const Icon = m.kind === 'video' ? Film : Image
                const fresh = !seen.viewed(workspace, pane, m)
                return (
                  <button key={m.id} aria-label={m.name} aria-description={fresh ? 'New' : 'Viewed'} onClick={() => open(m)}>
                    <Icon aria-hidden="true" size={20} />
                    <span><bdi>{m.name}</bdi><small>{m.kind === 'image' ? 'Image' : 'Video'} · {
                      new Date(m.shownAt).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })
                    }</small></span>
                    {fresh && <strong>New</strong>}
                  </button>
                )
              })}
            </div>
          )}
        </dialog>
      )}
    </Gallery.Provider>
  )
}

function Preview({ client, workspace, paneId, generation, item, viewed, back }: {
  client: Client; workspace: string; paneId: string; generation: string
  item: MediaRef; viewed: () => void; back: () => void
}) {
  const [actual, setActual] = useState(false)
  const frame = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (actual) frame.current?.focus({ preventScroll: true })
  }, [actual])
  const [attempt, retry] = useState(0)
  const [progress, update] = useState(0)
  const [url, display] = useState('')
  const [failed, fail] = useState(false)
  // The parent keys this component by the complete media stamp and session.
  // Polling replaces inventory objects even when the file has not changed.
  const source = useRef(item)
  useLayoutEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let blob = ''
    update(0)
    display('')
    void readMedia(client, { workspaceId: workspace, paneId, generation }, source.current, signal, update)
      .then((data) => {
        if (signal.aborted) return
        blob = URL.createObjectURL(data)
        display(blob)
      })
      .catch(() => { if (!signal.aborted) fail(true) })
    return () => {
      controller.abort()
      if (blob) URL.revokeObjectURL(blob)
    }
  }, [client, workspace, paneId, generation, attempt])
  return (
    <div className="media-preview">
      <bdi>{item.name}</bdi>
      {failed ? (
        <>
          <p role="alert">Unable to preview this file. It may have changed or use an unsupported format.</p>
          <button onClick={() => { fail(false); retry(attempt + 1) }}>Retry</button>
        </>
      ) : !url ? (
        <progress aria-label="Loading media" value={progress} />
      ) : item.kind === 'image' ? (
        <div className="media-frame" ref={frame} data-actual={actual}
          role="region" aria-label="Image preview" tabIndex={actual ? 0 : -1}>
          <img src={url} alt={item.name} onLoad={viewed} onError={() => { setActual(false); fail(true) }} />
        </div>
      ) : (
        <video src={url} aria-label={item.name} controls playsInline preload="metadata" onLoadedMetadata={viewed} onError={() => fail(true)} />
      )}
      <div className="media-tools">
        <button onClick={back}>{url || failed ? 'All media' : 'Cancel'}</button>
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
