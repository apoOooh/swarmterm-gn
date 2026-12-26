import {
  MEDIA_CHUNK_BYTES, MEDIA_IMAGE_BYTES, MEDIA_SMALL_CHUNK_BYTES, MEDIA_THUMB_BYTES, MEDIA_VIDEO_BYTES, MEDIA_VERSION,
  type MediaChunk, type MediaRef, type Request, type Response, type Workspace,
} from '../../src/remote/protocol'
import type { Client } from './client'

export function stamp(m: MediaRef) {
  return JSON.stringify([m.id, m.name, m.kind, m.shownAt, m.bytes])
}

const formats = {
  image: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
  video: ['video/mp4', 'video/quicktime', 'video/webm'],
}

function binary(data: unknown, length?: number) {
  if (typeof data !== 'string' || (length !== undefined && data.length !== Math.ceil(length / 3) * 4)) {
    throw Error('Invalid chunk length')
  }
  const raw = atob(data)
  if ((length !== undefined && raw.length !== length) || btoa(raw) !== data) throw Error('Invalid media encoding')
  return Uint8Array.from(raw, (char) => char.charCodeAt(0))
}

function decode(item: MediaRef, chunk: MediaChunk, offset: number, length: number, previous?: MediaChunk) {
  const { size, version, mime, data } = chunk
  const limit = item.kind === 'image' ? MEDIA_IMAGE_BYTES : MEDIA_VIDEO_BYTES
  if (!formats[item.kind].includes(mime) || !Number.isSafeInteger(size) || size <= offset || size > limit ||
      (item.bytes !== undefined && size !== item.bytes) ||
      typeof version !== 'string' || !MEDIA_VERSION.test(version) || version.split(':')[1] !== String(size) ||
      (previous && (previous.version !== version || previous.mime !== mime || previous.size !== size))) {
    throw Error('Invalid media metadata')
  }
  return binary(data, Math.min(size - offset, length))
}

// A cancelled request still has a reply in flight. Serialize across dialog
// lifetimes without retaining any response in the queue. The client decides
// how long to wait for a reply.
// A late chunk can arrive before React unmounts the previous viewer.
// Fence the next read as soon as the authenticated inventory changes.
const inventories = new WeakMap<Client, Workspace[]>()
export function mediaInventory(client: Client, rows: Workspace[]) {
  inventories.set(client, rows)
}

const pending = new WeakMap<Client, Promise<void>>()
function request(client: Client, item: MediaRef, payload: Omit<Request, 'id'>, signal: AbortSignal) {
  const reply = (pending.get(client) ?? Promise.resolve()).then(() => {
    signal.throwIfAborted()
    const rows = inventories.get(client)
    if (rows && !rows.find(w => w.id === payload.workspaceId)?.panes.some(p =>
      p.id === payload.paneId && p.generation === payload.generation &&
      (item.inline || p.media?.some(m => stamp(m) === stamp(item))))) throw Error('Media no longer available')
    return client.request(payload)
  })
  pending.set(client, reply.then(() => {}, () => {}))
  return reply
}

type Target = { workspaceId: string; paneId: string; generation: string }

/** The small preview a PC makes of an image. */
const reasons = [
  'Attachment unavailable. The PC copy expired or was removed.',
  'Attachment changed. The original preview is unavailable.',
  'This image could not be decoded.',
]

export function previewReason(error: unknown) {
  return error instanceof Error && reasons.includes(error.message) ? error.message : undefined
}

export async function readThumbnail(client: Client, target: Target, item: MediaRef, signal: AbortSignal) {
  const { error, thumb } = await request(client, item, { op: 'media.thumb', ...target, mediaId: item.id }, signal)
  signal.throwIfAborted()
  if (error !== undefined || thumb?.mime !== 'image/webp') throw Error(error || 'Preview unavailable')
  const bytes = binary(thumb.data)
  if (!bytes.length || bytes.length > MEDIA_THUMB_BYTES) throw Error('Invalid preview size')
  return new Blob([bytes], { type: thumb.mime })
}

export async function readMedia(
  client: Client, target: Target, item: MediaRef, signal: AbortSignal,
  progress: (fraction: number) => void, limit = Infinity,
) {
  const parts: BlobPart[] = []
  const clear = () => { parts.length = 0 }
  signal.addEventListener('abort', clear, { once: true })
  try {
    let offset = 0
    let previous: MediaChunk | undefined
    // A large chunk holds up messages behind it. Use it only on a link that
    // returned the last one within a second.
    let length = item.small ? MEDIA_SMALL_CHUNK_BYTES : MEDIA_CHUNK_BYTES
    do {
      const started = performance.now()
      const { error, chunk }: Response = await request(client, item, {
        op: 'media.read', ...target, mediaId: item.id, offset, ...(item.small && { length }),
        ...(previous && { version: previous.version }),
      }, signal)
      signal.throwIfAborted()
      if (error !== undefined || !chunk) throw Error(error || 'Media unavailable')
      if (chunk.size > limit) throw Error('Too large to load unasked')
      const bytes = decode(item, chunk, offset, length, previous)
      parts.push(bytes)
      offset += bytes.length
      progress(offset / chunk.size)
      previous = chunk
      if (item.small) length = performance.now() - started < 1000 ? MEDIA_CHUNK_BYTES : MEDIA_SMALL_CHUNK_BYTES
    } while (offset < previous.size)
    return new Blob(parts, { type: previous.mime })
  } finally {
    signal.removeEventListener('abort', clear)
    clear()
  }
}
