import {
  MEDIA_CHUNK_BYTES, MEDIA_IMAGE_BYTES, MEDIA_VIDEO_BYTES, MEDIA_VERSION,
  type MediaChunk, type MediaRef, type Request, type Response,
} from '../../src/remote/protocol'
import type { Client } from './client'

const formats = {
  image: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
  video: ['video/mp4', 'video/quicktime', 'video/webm'],
}

function decode(item: MediaRef, chunk: MediaChunk, offset: number, previous?: MediaChunk) {
  const { size, version, mime, data } = chunk
  const limit = item.kind === 'image' ? MEDIA_IMAGE_BYTES : MEDIA_VIDEO_BYTES
  if (!formats[item.kind].includes(mime) || !Number.isSafeInteger(size) || size <= offset || size > limit ||
      (item.bytes !== undefined && size !== item.bytes) ||
      typeof version !== 'string' || !MEDIA_VERSION.test(version) || version.split(':')[1] !== String(size) ||
      (previous && (previous.version !== version || previous.mime !== mime || previous.size !== size))) {
    throw Error('Invalid media metadata')
  }
  const length = Math.min(size - offset, MEDIA_CHUNK_BYTES)
  if (typeof data !== 'string' || data.length !== Math.ceil(length / 3) * 4) throw Error('Invalid chunk length')
  const binary = atob(data)
  if (binary.length !== length || btoa(binary) !== data) throw Error('Invalid media encoding')
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

// A cancelled request still has a reply in flight. Serialize across dialog
// lifetimes without retaining any response in the queue.
const pending = new WeakMap<Client, Promise<void>>()
function request(client: Client, payload: Omit<Request, 'id'>, signal: AbortSignal) {
  const reply = (pending.get(client) ?? Promise.resolve()).then(() => {
    signal.throwIfAborted()
    return client.request(payload)
  })
  pending.set(client, reply.then(() => new Promise<void>((resolve) => window.setTimeout(resolve, 55)), () => {}))
  return reply
}

export async function readMedia(
  client: Client, target: { workspaceId: string; paneId: string; generation: string },
  item: MediaRef, signal: AbortSignal, progress: (fraction: number) => void,
) {
  const parts: BlobPart[] = []
  const clear = () => { parts.length = 0 }
  signal.addEventListener('abort', clear, { once: true })
  try {
    let offset = 0
    let previous: MediaChunk | undefined
    do {
      const { error, chunk }: Response = await request(client, {
        op: 'media.read', ...target, mediaId: item.id, offset,
        ...(previous && { version: previous.version }),
      }, signal)
      signal.throwIfAborted()
      if (error !== undefined || !chunk) throw Error('Media unavailable')
      const bytes = decode(item, chunk, offset, previous)
      parts.push(bytes)
      offset += bytes.length
      progress(offset / chunk.size)
      previous = chunk
    } while (offset < previous.size)
    return new Blob(parts, { type: previous.mime })
  } finally {
    signal.removeEventListener('abort', clear)
    clear()
  }
}
