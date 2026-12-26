import { saveAttachment, type FileTarget, type PhoneFile } from '@/tauri/remote-files'
import { random, valid } from './channel'
import { refuse } from './reason'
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
  deadline: number
  expires: number
  timer: ReturnType<typeof setTimeout>
}
const pending = new Map<string, Upload>()
const TTL = 5 * 60_000
const MAX_AGE = 30 * 60_000
// One send needs ATTACHMENT_COUNT. Interrupted sends leave the rest behind.
const MAX_PENDING = ATTACHMENT_COUNT * 2

function discard(handle: string) {
  clearTimeout(pending.get(handle)?.timer)
  pending.delete(handle)
}

// One prompt can span several sequential files. A valid chunk keeps its
// siblings alive, but cannot revive expired handles or extend the hard cap.
function progress(scope: string) {
  const now = Date.now()
  for (const [handle, item] of pending) {
    if (item.scope !== scope || item.expires <= now) continue
    const expires = Math.min(now + TTL, item.deadline)
    if (expires <= item.expires) continue
    clearTimeout(item.timer)
    item.expires = expires
    item.timer = setTimeout(() => discard(handle), expires - now)
  }
}

export function clearUploads() {
  for (const handle of pending.keys()) discard(handle)
}

function lookup(scope: string, handle: string) {
  const item = valid(handle) && pending.get(handle)
  if (!item || item.expires <= Date.now()) refuse('uploadLost')
  if (item.scope !== scope) refuse('uploadChanged')
  return item
}

export function upload(q: Request, scope: string) {
  const { name, size, offset, data } = q
  if (typeof name !== 'string' || name.length > 255 || /[\p{C}/\\:]/u.test(name) ||
      typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0 || size > ATTACHMENT_BYTES ||
      typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset >= size ||
      typeof data !== 'string' || data.length > 4 * Math.ceil(ATTACHMENT_CHUNK_BYTES / 3)) refuse('uploadType')
  const extension = ATTACHMENT_EXTENSIONS.find(ext => name.toLowerCase().endsWith('.' + ext)) ?? refuse('uploadType')
  const bytes = atob(data)
  if (bytes.length !== Math.min(size - offset, ATTACHMENT_CHUNK_BYTES) || btoa(bytes) !== data) fail()
  if (offset === 0) {
    if (q.handle !== undefined) fail()
    // The phone uploads one send at a time, so the oldest ones are abandoned.
    for (const handle of pending.keys()) {
      if (pending.size < MAX_PENDING) break
      discard(handle)
    }
    progress(scope)
    const handle = random()
    pending.set(handle, {
      extension, scope, name, size, received: bytes.length, chunks: [data],
      deadline: Date.now() + MAX_AGE, expires: Date.now() + TTL, timer: setTimeout(() => discard(handle), TTL),
    })
    return { id: q.id, handle }
  }
  const handle = q.handle ?? fail()
  const item = lookup(scope, handle)
  if (item.received !== offset || item.name !== name || item.size !== size) fail()
  item.chunks.push(data)
  item.received += bytes.length
  progress(scope)
  return { id: q.id, handle }
}

export async function resolveAttachments(q: Request, target: FileTarget, scope: string, check: () => void, owner = q.paneId) {
  const handles = q.attachments
  if (!Array.isArray(handles) || !handles.length || handles.length > ATTACHMENT_COUNT ||
      new Set(handles).size !== handles.length) fail()
  const items = handles.map(handle => lookup(scope, handle))
  if (items.some(item => item.received !== item.size)) fail()
  handles.forEach(discard)
  const paths = []
  for (const { extension, chunks, expires } of items) {
    check()
    if (expires <= Date.now()) refuse('uploadLost')
    const path = await saveAttachment(target, { extension, chunks }, owner)
      .catch(error => refuse(error === 'attachment-limit' ? 'uploadLimit'
        : error === 'attachment-target' ? 'uploadChanged' : 'uploadStorage'))
    if (!path || /[\p{C}"\p{Zl}\p{Zp}]/u.test(path)) fail()
    paths.push('"' + path + '"')
  }
  check()
  return paths.join(' ')
}
