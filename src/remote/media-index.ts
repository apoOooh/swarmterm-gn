import { fileName, MEDIA_GALLERY_MAX, type MediaItem } from '@/lib/media-gallery'
import { useMediaStore } from '@/store/media-store'
import { checkDetectedMedia, readRemoteImage, readRemoteMediaChunk } from '@/tauri/files'
import { isTerminalAgentAlive } from '@/tauri/terminal'
import { random, valid } from './channel'
import { refuse } from './reason'
import { thumbnail } from './thumbnail'
import {
  fail, MEDIA_CHUNK_BYTES, MEDIA_IMAGE_BYTES, MEDIA_PER_PANE, MEDIA_SMALL_CHUNK_BYTES, MEDIA_VERSION, MEDIA_VIDEO_BYTES,
  type MediaRef, type Message, type Request, type Response,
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

function eligiblePath(path: string) {
  if (!/^[a-z]:[\\/][^:]+$/i.test(path) || /[\\/]swarmterm-(clipboard|marked|paste|phone-[a-z0-9]+)[\\/]/i.test(path)) return false
  const name = fileName(path)
  return name.length <= 96 && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>?"*|]/u.test(name)
}

function describe({ path, terminalId, label, kind, shownAt, version }: MediaItem): MediaRef | undefined {
  if (!terminalId || label !== undefined || !Number.isSafeInteger(shownAt) || shownAt < 0) return
  if (!eligiblePath(path)) return
  const name = fileName(path)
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

  const normalize = (s: string) => s.replaceAll('\\', '/').toLowerCase()

  function* references(m: Message) {
    if (m.role !== 'assistant' || m.activity) return
    // An entire path line is literal, even if the filename contains spaces,
    // percent escapes or an earlier extension. Never scan inside HTTP URLs.
    for (const line of m.text.matchAll(/[^\r\n]+/g)) {
      const whole = line[0].trim()
      if (/^[a-z]:[\\/][^"<>|?*:]+\.(?:png|jpe?g|gif|webp|mp4|mov|webm)$/i.test(whole)) {
        const start = line.index + line[0].indexOf(whole)
        yield { value: whole, start, end: start + whole.length, standalone: true }
        continue
      }
      // Prose and links may only match a previously registered gallery file.
      const paths = /(?:^|[\s"'\x60(\[{<])([a-z]:[\\/][^"<>|?*:]+?\.(?:png|jpe?g|gif|webp|mp4|mov|webm))(?=$|[\s"'\x60)\]}>,;!]|\.(?:\s|$))/gi
      for (const hit of line[0].matchAll(paths)) {
        const raw = hit[1]
        const end = line.index + hit.index + hit[0].length
        const start = end - raw.length
        const prefix = m.text.slice(Math.max(line.index, start - 64), start)
        if (/https?:\/\/\S*$/i.test(prefix)) continue
        let value = raw
        if (/\]\(\s*<?$/.test(prefix)) {
          try { value = decodeURIComponent(raw) } catch { continue }
        }
        yield { value, start, end, standalone: false }
      }
    }
  }

  // A TUI may abbreviate the path or omit it altogether. Only consider
  // recent files in the workspace from the latest live reply. Check both
  // spelling and canonical result before entering normal gallery detection.
  async function detect(terminalId: string, cwd: string, source: string, message: Message, current: () => boolean) {
    const age = 5 * 60_000
    const now = Date.now()
    const at = Date.parse(message.at ?? '')
    if (!(at >= now - age && at <= now) || !/^[a-z]:\//i.test(normalize(cwd))) return
    const root = normalize(cwd).replace(/\/+$/, '') + '/'
    const paths = new Set<string>()
    for (const { value, standalone } of references(message)) {
      if (!standalone) continue
      const decoded = normalize(value)
      if (!decoded.startsWith(root) || !/\.(png|jpe?g|gif|webp)$/i.test(decoded) ||
          decoded.split('/').some(part => !part || /[. ]$/.test(part)) ||
          /[\p{C}<>?"*|]/u.test(decoded) || !eligiblePath(decoded)) continue
      paths.add(value)
      if (paths.size >= MEDIA_PER_PANE) break
    }
    if (!paths.size) return
    const offered = [...paths]
    const hits = await checkDetectedMedia(terminalId, offered).catch(() => [])
    if (!current()) return
    hits.forEach((hit, i) => {
      if (!hit || normalize(hit.path) !== normalize(offered[i]) || hit.mtimeMs < now - age ||
          hit.mtimeMs > now || hit.size <= 0 || hit.size > MEDIA_IMAGE_BYTES) return
      useMediaStore.getState().detect({
        terminalId, source, path: hit.path, kind: 'image', shownAt: now, opened: false,
        version: hit.mtimeMs + ':' + hit.size,
      })
    })
  }

  // Annotation only uses existing handles, even while detection is pending.
  function annotate(generation: string, messages: Message[]) {
    const eligible = entries.filter(e => e.generation === generation && e.ref)
    for (const m of messages) {
      if (m.role !== 'assistant' || m.activity) continue
      // An empty array tells the phone not to guess by basename, including
      // Markdown destinations containing encoded drive letters or extensions.
      const refs: NonNullable<Message['media']> = []
      m.media = refs
      for (const { value, start, end } of references(m)) {
        const decoded = normalize(value)
        const matches = eligible.filter(e => normalize(e.item.path) === decoded)
        if (matches.length !== 1) continue
        const id = matches[0].ref!.id
        if (!refs.some(r => r.id === id)) refs.push({ start, end, id })
        if (refs.length === eligible.length) break
      }
    }
  }

  return { list, read, thumb, reset, annotate, detect }
}
