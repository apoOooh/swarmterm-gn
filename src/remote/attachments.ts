import { saveAttachment, type FileTarget, type PhoneFile } from '@/tauri/remote-files'
import { random, valid } from './channel'
import {
  ATTACHMENT_BYTES, ATTACHMENT_CHUNK_BYTES, ATTACHMENT_COUNT, ATTACHMENT_EXTENSIONS,
  fail, type Request,
} from './protocol'

// Authenticated desktop controller only. Stage chunks in memory so abandoned
// uploads never touch disk. resetPeer clears this even on a transport retry.
type Upload = PhoneFile & {
  scope: string
  name: string
  size: number
  received: number
  expires: number
  timer: ReturnType<typeof setTimeout>
}
const pending = new Map<string, Upload>()
const TTL = 5 * 60_000

function discard(handle: string) {
  clearTimeout(pending.get(handle)?.timer)
  pending.delete(handle)
}

export function clearUploads() {
  for (const handle of pending.keys()) discard(handle)
}

function scope(q: Request) {
  return JSON.stringify([q.workspaceId, q.paneId, q.generation, q.action])
}

function lookup(q: Request, handle: string) {
  const item = valid(handle) && pending.get(handle)
  if (!item || item.scope !== scope(q) || item.expires <= Date.now()) fail()
  return item
}

export function upload(q: Request) {
  const { name, size, offset, data } = q
  if (typeof name !== 'string' || name.length > 255 || /[\p{C}/\\:]/u.test(name) ||
      typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0 || size > ATTACHMENT_BYTES ||
      typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset >= size ||
      typeof data !== 'string' || data.length > 4 * Math.ceil(ATTACHMENT_CHUNK_BYTES / 3)) fail()
  const extension = ATTACHMENT_EXTENSIONS.find(ext => name.toLowerCase().endsWith('.' + ext)) ?? fail()
  const bytes = atob(data)
  if (bytes.length !== Math.min(size - offset, ATTACHMENT_CHUNK_BYTES) || btoa(bytes) !== data) fail()
  if (offset === 0) {
    if (q.handle !== undefined || pending.size >= ATTACHMENT_COUNT * 2) fail()
    const handle = random()
    pending.set(handle, {
      extension, scope: scope(q), name, size, received: bytes.length, chunks: [data],
      expires: Date.now() + TTL, timer: setTimeout(() => discard(handle), TTL),
    })
    return { id: q.id, handle }
  }
  const handle = q.handle ?? fail()
  const item = lookup(q, handle)
  if (item.received !== offset || item.name !== name || item.size !== size) fail()
  item.chunks.push(data)
  item.received += bytes.length
  return { id: q.id, handle }
}

export async function resolveAttachments(q: Request, target: FileTarget, check: () => void) {
  const handles = q.attachments
  if (!Array.isArray(handles) || !handles.length || handles.length > ATTACHMENT_COUNT ||
      new Set(handles).size !== handles.length) fail()
  const items = handles.map(handle => lookup(q, handle))
  if (items.some(item => item.received !== item.size)) fail()
  handles.forEach(discard)
  const paths = []
  for (const { extension, chunks, expires } of items) {
    check()
    if (expires <= Date.now()) fail()
    const path = await saveAttachment(target, { extension, chunks })
    if (!path || /[\p{C}"\p{Zl}\p{Zp}]/u.test(path)) fail()
    paths.push('"' + path + '"')
  }
  check()
  return paths.join(' ')
}
