import { readAttachmentImage } from '@/tauri/remote-files'
import { fileName, MEDIA_GALLERY_MAX, type MediaItem } from '@/lib/media-gallery'
import { useMediaStore } from '@/store/media-store'
import { checkDetectedMedia, registerOpenedMedia, readRemoteImage, readRemoteMediaChunk } from '@/tauri/files'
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
  /** Another live pane independently linked the same registered file. */
  base?: Entry
  item: MediaItem
  generation?: string
  ref?: MediaRef
  /** File identity survives reconnects. Permission to continue a read does not. */
  stream?: { version?: string; started?: string }
  /** Small preview of this file version, kept across reconnects. */
  thumb?: string
  upload?: { pane: string; owner: string; mime: string }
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
  // Recent gallery slots are not the lifetime of a link in loaded history.
  // Keep only small, scoped descriptors. Never accept a path in a phone RPC.
  const history = new Map<string, Entry>()
  let lastImage: { entry: Entry; data: ArrayBuffer; version: string } | undefined
  function retain(key: string, entry: Entry) {
    if (history.size >= 8192) history.delete(history.keys().next().value!)
    history.set(key, entry)
    return entry
  }

  function sync(items: MediaItem[]) {
    const links = entries.filter(e => e.base)
    const previous = new Map(entries.filter(e => !e.base).map(entry => [entry.item.path, entry]))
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
    // A linked handle expires with the original gallery item or version.
    const retained = links.filter(e => e.base && entries.includes(e.base) && e.base.item.opened)
    entries = [...entries, ...retained].sort((a, b) => b.item.shownAt - a.item.shownAt)
    // Falling out of the visible window invalidates a handle permanently.
    const counts = new Map<string, number>()
    for (const entry of entries) {
      const { item, generation } = entry
      if (generation && item.opened && (counts.get(generation) ?? 0) < MEDIA_PER_PANE) {
        entry.ref ??= describe(item)
        if (entry.ref) counts.set(generation, (counts.get(generation) ?? 0) + 1)
      } else {
        delete entry.ref
      }
    }
  }

  sync(useMediaStore.getState().items)
  useMediaStore.subscribe((next, prev) => {
    if (next.items !== prev.items) sync(next.items)
  })

  function reset(retry: boolean) {
    if (!retry) history.clear()
    else for (const entry of history.values()) if (entry.stream) delete entry.stream.started
    lastImage = undefined
    for (const entry of entries) {
      if (entry.ref) entry.ref = { ...entry.ref, id: random() }
      if (entry.stream) delete entry.stream.started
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
    const entry = history.get(mediaId) ?? entries.find(e => e.generation === generation && e.ref?.id === mediaId) ??
      Array.from(history.values()).find(e => e.generation === generation && e.ref?.id === mediaId) ?? fail()
    if (entry.generation !== generation) fail()
    if (entry.item.terminalId !== tid || (entry.upload && entry.upload.pane !== paneId)) fail()
    async function check() {
      if (!await isTerminalAgentAlive(tid)) fail()
      if (guard() !== tid || entry.ref?.id !== mediaId ||
          (!entries.includes(entry) && !Array.from(history.values()).includes(entry))) fail()
    }
    async function whileOpen<T>(work: () => Promise<T>) {
      await check()
      const result = await work()
      await check()
      return result
    }
    return { entry, whileOpen }
  }

  async function original(entry: Entry) {
    const upload = entry.upload ?? fail()
    return readAttachmentImage(upload.owner, entry.item.path).catch(error =>
      refuse(error === 'attachment-changed' ? 'attachmentModified' :
        error === 'attachment-missing' ? 'attachmentMissing' : 'media'))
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
    const stream = entry.stream ??= {}
    if (offset >= (entry.ref?.bytes ?? limit(item.kind)) ||
        (offset && (stream.started !== q.mediaId || stream.version !== version))) fail()

    if (entry.upload) {
      const mime = entry.upload.mime
      return whileOpen(async () => {
        if (!offset) {
          const data = await original(entry)
          lastImage = { entry, data, version: '0:' + data.byteLength + ':' + random() }
        }
        const image = lastImage
        if (!image || image.entry !== entry || (offset && image.version !== version) ||
            offset >= image.data.byteLength) fail()
        const size = image.data.byteLength
        const part = new Uint8Array(image.data, offset, Math.min(size - offset, length ?? MEDIA_CHUNK_BYTES))
        let binary = ''
        for (let i = 0; i < part.length; i += 8192) binary += String.fromCharCode(...part.subarray(i, i + 8192))
        stream.version = image.version
        stream.started = q.mediaId
        if (offset + part.length >= size) lastImage = undefined
        return { id, chunk: { mime, size, version: image.version, data: btoa(binary) } }
      })
    }
    try {
      const chunk = await whileOpen(() =>
        readRemoteMediaChunk(item.path, offset, version ?? stream.version ?? item.version, length))
      if (offset && stream.version !== version) fail()
      const { mime, size, data } = chunk
      if (!MEDIA_VERSION.test(chunk.version) || !chunk.version.startsWith(item.version + ':') ||
          size !== entry.ref?.bytes || (stream.version && stream.version !== chunk.version) ||
          size > limit(item.kind) || size <= offset || data.length > Math.ceil((length ?? MEDIA_CHUNK_BYTES) / 3) * 4) fail()
      stream.version = chunk.version
      stream.started = q.mediaId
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
    if (entry.upload) {
      const data = await whileOpen(async () => thumbnail(await original(entry)))
      if (!data) refuse('attachmentDecode')
      return { id: q.id, thumb: { mime: 'image/webp', data } }
    }
    if (item.kind !== 'image' || !version) fail()
    try {
      const data = await whileOpen(async () => entry.thumb ?? thumbnail(await readRemoteImage(item.path, version)))
      if (!data) fail()
      if (!entry.ref?.inline) entry.thumb = data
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
        yield { value: whole, start, end: start + whole.length, linked: true }
        continue
      }
      // Plain prose may only match an existing gallery item.
      const paths = /(?:^|[\s"'\x60(\[{<])([a-z]:[\\/][^"<>|?*:]+?\.(?:png|jpe?g|gif|webp|mp4|mov|webm))(?=$|[\s"'\x60)\]}>,;!]|\.(?:\s|$))/gi
      for (let hit = paths.exec(line[0]); hit; hit = paths.exec(line[0])) {
        const raw = hit[1]
        const end = line.index + hit.index + hit[0].length
        const start = end - raw.length
        const prefix = m.text.slice(Math.max(line.index, start - 64), start)
        if (/https?:\/\/\S*$/i.test(prefix)) continue
        const markdown = /\]\(\s*(<?)$/.exec(prefix)
        const code = prefix.endsWith('\x60')
        if (markdown || code) {
          // Consume the whole delimited filename, including spaces, earlier
          // extensions and balanced parentheses. Never probe a partial path.
          const tail = line[0].slice(start - line.index)
          const match = code ? /^([^\x60]+)\x60/.exec(tail)
            : markdown?.[1] ? /^([^<>]+)>\s*\)/.exec(tail)
            : /^((?:[^()]|\([^()]*\))+)\)/.exec(tail)
          if (!match) continue
          paths.lastIndex = start - line.index + match[0].length
          let value = match[1]
          if (markdown) {
            try { value = decodeURIComponent(value) } catch { continue }
          }
          if (/\.(?:png|jpe?g|gif|webp|mp4|mov|webm)$/i.test(value))
            yield { value, start, end: start + match[1].length, linked: true }
        } else yield { value: raw, start, end, linked: false }
      }
    }
  }

  // Inspect assistant links in the page actually being read, newest first.
  // Never take a path from the phone or infer one from a basename.
  async function detect(terminalId: string, cwd: string, source: string, messages: Message[],
    owner: { generation: string; lastMediaProbe?: { paths: string; at: number } }, current: () => boolean) {
    if (!/^[a-z]:\//i.test(normalize(cwd))) return
    const root = normalize(cwd).replace(/\/+$/, '') + '/'
    const paths = new Map<string, string>()
    for (let i = messages.length - 1; i >= 0 && paths.size < MEDIA_GALLERY_MAX; --i) {
      for (const { value, linked } of references(messages[i])) {
        if (!linked || value.length > 4096) continue
        const decoded = normalize(value)
        if (!decoded.startsWith(root) || decoded.split('/').some(part => !part || /[. ]$/.test(part)) ||
            /[\p{C}<>?"*|]/u.test(decoded) || !eligiblePath(decoded)) continue
        if (!paths.has(decoded)) paths.set(decoded, value)
        if (paths.size >= MEDIA_GALLERY_MAX) break
      }
    }
    const offered = [...paths.values()]
    const probe = JSON.stringify(offered)
    if (!offered.length || (owner.lastMediaProbe?.paths === probe &&
        Date.now() - owner.lastMediaProbe.at < 5000)) return
    const hits: Awaited<ReturnType<typeof checkDetectedMedia>> = []
    // Native detection accepts at most twenty candidates per call.
    for (let at = 0; at < offered.length; at += 20) {
      const part = offered.slice(at, at + 20)
      const found = await checkDetectedMedia(terminalId, part).catch(() => undefined)
      if (!found || !current()) return
      hits.push(...part.map((_, i) => found[i] ?? null))
    }
    // Older pages are not polled again. Register before annotating the
    // response so links on those pages receive an exact handle too.
    for (let i = hits.length - 1; i >= 0; --i) {
      if (!current()) return
      const hit = hits[i]
      if (!hit || normalize(hit.path) !== normalize(offered[i])) continue
      const kind = /\.(mp4|mov|webm)$/i.test(hit.path) ? 'video' : 'image'
      if (!Number.isSafeInteger(hit.mtimeMs) || hit.mtimeMs < 0 ||
          !Number.isSafeInteger(hit.size) || hit.size <= 0 || hit.size > limit(kind)) continue
      const version = hit.mtimeMs + ':' + hit.size
      const same = (e: Entry) => normalize(e.item.path) === normalize(hit.path) && e.item.version === version
      const bound = () => entries.some(e => e.ref && e.generation === owner.generation && same(e)) ||
        [...history.values()].some(e => !e.upload && e.generation === owner.generation && same(e))
      if (bound()) continue
      try {
        if (normalize(await registerOpenedMedia(hit.path)) !== normalize(hit.path)) continue
      } catch { continue }
      if (!current()) return
      if (bound()) continue
      const item: MediaItem = { terminalId, source, path: hit.path, kind, shownAt: Date.now(), opened: true, version }
      // A linked image can be displaced from the gallery even within this page.
      const base = entries.find(e => !e.base && same(e))
      if (!base) useMediaStore.getState().detect(item)
      else if (base.item.opened && describe(base.item)) {
        // Desktop storage deduplicates by path. Keep a separate handle
        // instead of moving the desktop item out of the original pane.
        const others = entries.filter(e => e.base && !(same(e) && e.item.terminalId === terminalId))
        entries = [{ item, generation: owner.generation, base }, ...others.slice(0, MEDIA_GALLERY_MAX - 1),
          ...entries.filter(e => !e.base)]
        sync(useMediaStore.getState().items)
      }
      const gallery = entries.find(e => e.ref && e.generation === owner.generation && same(e))
      const ref = gallery?.ref ?? describe(item)
      if (ref) retain(ref.id, { item, generation: owner.generation, ref: { ...ref, inline: true },
        stream: gallery ? (gallery.stream ??= {}) : {} })
    }
    owner.lastMediaProbe = { paths: probe, at: Date.now() }
  }

  function uploads(generation: string, terminalId: string, pane: string, owner: string, m: Message) {
    const paths = /"([a-z]:[\\/][^"\r\n]{1,2048}?[\\/]swarmterm-phone-[a-z0-9]{24}[\\/]attachment\.(png|jpe?g|webp))"/gi
    const refs: NonNullable<Message['media']> = []
    for (const match of m.text.matchAll(paths)) {
      const path = match[1]
      const key = JSON.stringify([generation, pane, path])
      const ext = match[2].toLowerCase()
      const name = fileName(path)
      const ref: MediaRef = { id: random(), name, kind: 'image', shownAt: 0, small: true, inline: true }
      const entry = history.get(key) ?? retain(key, {
        generation, ref, upload: { pane, owner, mime: 'image/' + (ext === 'jpg' ? 'jpeg' : ext) },
        item: { terminalId, source: '', path, kind: 'image', shownAt: 0, opened: true },
      })
      const item = entry.ref!
      refs.push({ start: match.index, end: match.index + match[0].length, id: item.id, item })
      if (refs.length === 4) break
    }
    if (refs.length) m.media = refs
  }

  // Annotation only uses existing handles, even while detection is pending.
  function annotate(generation: string, messages: Message[], terminalId: string, pane: string, owner: string) {
    const eligible = new Map<string, Entry>()
    for (const entry of [...history.values(), ...entries]) {
      if (entry.generation === generation && !entry.upload && entry.ref)
        eligible.set(normalize(entry.item.path), entry)
    }
    for (const m of messages) {
      if (m.role === 'user' && !m.activity) uploads(generation, terminalId, pane, owner, m)
      if (m.role !== 'assistant' || m.activity) continue
      // An empty array tells the phone not to guess by basename, including
      // Markdown destinations containing encoded drive letters or extensions.
      const refs: NonNullable<Message['media']> = []
      m.media = refs
      for (const { value, start, end } of references(m)) {
        const decoded = normalize(value)
        const match = eligible.get(decoded)
        if (!match?.ref) continue
        const id = match.ref.id
        if (!refs.some(r => r.id === id)) {
          const item: MediaRef = { ...match.ref, inline: true }
          if (!history.has(id)) retain(id, { item: match.item, generation, ref: item, stream: match.stream ??= {} })
          refs.push({ start, end, id, item })
        }
        if (refs.length === eligible.size) break
      }
    }
  }

  return { list, read, thumb, reset, annotate, detect }
}
