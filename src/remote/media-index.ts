import { fileName, MEDIA_GALLERY_MAX, type MediaItem } from '@/lib/media-gallery'
import { useMediaStore } from '@/store/media-store'
import { readRemoteImage, readRemoteMediaChunk } from '@/tauri/files'
import { isTerminalAgentAlive } from '@/tauri/terminal'
import { random, valid } from './channel'
import { refuse } from './reason'
import { thumbnail } from './thumbnail'
import {
  fail, MEDIA_CHUNK_BYTES, MEDIA_IMAGE_BYTES, MEDIA_PER_PANE, MEDIA_SMALL_CHUNK_BYTES, MEDIA_VERSION, MEDIA_VIDEO_BYTES,
  type MediaRef, type Request, type Response,
} from './protocol'

const target = ['id', 'op', 'workspaceId', 'paneId', 'generation', 'mediaId']
const fields = new Set([...target, 'offset', 'version', 'length'])
const limit = (kind: MediaItem['kind']) => kind === 'image' ? MEDIA_IMAGE_BYTES : MEDIA_VIDEO_BYTES

type Entry = {
  item: MediaItem
  generation?: string
  ref?: MediaRef
  /** File identity survives reconnects. Permission to continue a read does not. */
  version?: string
  started?: boolean
  /** Small preview of this file version, kept across reconnects. */
  thumb?: string
}

function describe({ path, terminalId, label, kind, shownAt, version }: MediaItem): MediaRef | undefined {
  if (!terminalId || label !== undefined || !Number.isSafeInteger(shownAt) || shownAt < 0) return
  if (!/^[a-z]:[\\/][^:]+$/i.test(path) || /[\\/]swarmterm-(clipboard|marked|paste|phone-[a-z0-9]+)[\\/]/i.test(path)) return
  const name = fileName(path)
  if (name.length > 96 || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>?"*|]/u.test(name)) return
  if (kind === 'image' ? !/\.(png|jpe?g|gif|webp)$/i.test(name) : !/\.(mp4|mov|webm)$/i.test(name)) return
  // Ctrl+click-only rows have no detection stamp to pin the first read.
  if (typeof version !== 'string' || !/^\d{1,20}:[1-9]\d{0,7}$/.test(version)) return
  const bytes = Number(version.split(':')[1])
  if (bytes > limit(kind)) return
  return { id: random(), name, kind, shownAt, bytes, small: true }
}

export function createMediaIndex(generationOf: (terminal: string) => string | undefined) {
  let entries: Entry[] = []

  function sync(items: MediaItem[]) {
    const previous = new Map(entries.map(entry => [entry.item.path, entry]))
    entries = items.slice(0, MEDIA_GALLERY_MAX).map(item => {
      const old = previous.get(item.path)
      // markOpened clones the row. Preserve even a failed binding, so a
      // delayed registration can never adopt the terminal's next session.
      if (old && old.item.shownAt === item.shownAt && old.item.version === item.version &&
          old.item.terminalId === item.terminalId && old.item.kind === item.kind && old.item.label === item.label) {
        old.item = item
        return old
      }
      return { item, generation: item.terminalId ? generationOf(item.terminalId) : undefined }
    })
    // Falling out of the visible window invalidates a handle permanently.
    const counts = new Map<string, number>()
    for (const entry of entries) {
      const { item, generation } = entry
      if (generation && item.opened && (counts.get(generation) ?? 0) < MEDIA_PER_PANE) {
        entry.ref ??= describe(item)
        if (entry.ref) counts.set(generation, (counts.get(generation) ?? 0) + 1)
      } else {
        delete entry.ref
        delete entry.started
      }
    }
  }

  sync(useMediaStore.getState().items)
  useMediaStore.subscribe((next, prev) => {
    if (next.items !== prev.items) sync(next.items)
  })

  function reset() {
    for (const entry of entries) {
      if (entry.ref) entry.ref = { ...entry.ref, id: random() }
      delete entry.started
    }
  }

  function list(generation: string) {
    const rows = entries.flatMap(e => e.generation === generation && e.ref ? [e.ref] : [])
    return rows.length ? rows : undefined
  }

  // Resolve one handle, then keep checking around the slow work that the
  // same peer may still see the same file in the same running pane.
  function open({ generation, mediaId, workspaceId, paneId }: Request, guard: () => string) {
    if (!valid(mediaId) || !valid(generation) || typeof workspaceId !== 'string' || typeof paneId !== 'string') fail()
    const tid = guard()
    const entry = entries.find(e => e.generation === generation && e.ref?.id === mediaId) ?? fail()
    if (entry.item.terminalId !== tid) fail()
    async function check() {
      if (!await isTerminalAgentAlive(tid)) fail()
      if (guard() !== tid || !entries.includes(entry) || entry.ref?.id !== mediaId) fail()
    }
    async function whileOpen<T>(work: () => Promise<T>) {
      await check()
      const result = await work()
      await check()
      return result
    }
    return { entry, whileOpen }
  }

  async function read(q: Request, guard: () => string): Promise<Response> {
    const { id, offset, version, length } = q
    const unit = length === undefined ? MEDIA_CHUNK_BYTES : MEDIA_SMALL_CHUNK_BYTES
    if (Object.keys(q).some(k => !fields.has(k)) ||
        (length !== undefined && length !== MEDIA_CHUNK_BYTES && length !== MEDIA_SMALL_CHUNK_BYTES) ||
        typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset % unit ||
        (offset === 0 ? version !== undefined : typeof version !== 'string' || !MEDIA_VERSION.test(version))) fail()

    const { entry, whileOpen } = open(q, guard)
    const { item } = entry
    if (offset >= (entry.ref?.bytes ?? limit(item.kind)) ||
        (offset && (!entry.started || entry.version !== version))) fail()

    try {
      const chunk = await whileOpen(() =>
        readRemoteMediaChunk(item.path, offset, version ?? entry.version ?? item.version, length))
      if (offset && entry.version !== version) fail()
      const { mime, size, data } = chunk
      if (!MEDIA_VERSION.test(chunk.version) || !chunk.version.startsWith(item.version + ':') ||
          size !== entry.ref?.bytes || (entry.version && entry.version !== chunk.version) ||
          size > limit(item.kind) || size <= offset || data.length > Math.ceil((length ?? MEDIA_CHUNK_BYTES) / 3) * 4) fail()
      entry.version = chunk.version
      entry.started = true
      return { id, chunk: { mime, size, version: chunk.version, data } }
    } catch {
      return refuse('media')
    }
  }

  /** A small preview made on this PC. The original stays here. */
  async function thumb(q: Request, guard: () => string): Promise<Response> {
    if (Object.keys(q).some(k => !target.includes(k))) fail()
    const { entry, whileOpen } = open(q, guard)
    const { item } = entry
    const { version } = item
    if (item.kind !== 'image' || !version) fail()
    try {
      const data = await whileOpen(async () => entry.thumb ?? thumbnail(await readRemoteImage(item.path, version)))
      if (!data) fail()
      entry.thumb = data
      return { id: q.id, thumb: { mime: 'image/webp', data } }
    } catch {
      return refuse('media')
    }
  }

  return { list, read, thumb, reset }
}
