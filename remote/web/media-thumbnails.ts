import type { MediaRef } from '../../src/remote/protocol'
import type { Client } from './client'
import { previewReason, readMedia, readThumbnail, stamp } from './media-read'

// An older PC only has originals. Load no more than this without a tap.
const UNASKED_BYTES = 512 * 1024

/** Videos and large originals of an older PC wait until the user opens them. */
export function hasThumbnail({ kind, small, bytes = 0 }: MediaRef) {
  return kind === 'image' && (!!small || bytes <= UNASKED_BYTES)
}

export { stamp } from './media-read'

async function thumbnail(blob: Blob, signal: AbortSignal) {
  signal.throwIfAborted()
  const source = document.createElement('img')
  const url = URL.createObjectURL(blob)
  const canvas = document.createElement('canvas')
  let timer: number | undefined
  let cancel: () => void = () => {}
  try {
    await new Promise<void>((resolve, reject) => {
      cancel = () => reject(Error('Thumbnail unavailable'))
      signal.addEventListener('abort', cancel)
      timer = window.setTimeout(cancel, 12000)
      source.onerror = cancel
      source.onload = () => resolve()
      source.src = url
    })
    signal.throwIfAborted()
    const { naturalWidth: w, naturalHeight: h } = source
    if (!w || !h) throw Error('Empty frame')
    const scale = Math.min(1, 420 / Math.max(w, h))
    canvas.width = Math.max(1, Math.round(w * scale))
    canvas.height = Math.max(1, Math.round(h * scale))
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((result) => result ? resolve(result) : reject(Error('Encoding failed')), 'image/webp', 0.82))
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
    source.removeAttribute('src')
    URL.revokeObjectURL(url)
    canvas.width = 0
  }
}

type Listener = (result: Blob | null, reason?: string) => void
type Job = { item: MediaRef; listeners: Set<Listener>; controller: AbortController }

// One queue per keyed MediaScope. Only visible tiles subscribe. Removing
// the last listener (including opening the viewer) releases the read.
// Retain at most one compressed frame per current pane entry.
export function thumbnails(client: Client, workspaceId: string, paneId: string, generation: string) {
  const cache = new Map<string, Blob>()
  const jobs = new Map<string, Job>()
  // Keep only the most recent verified original of an older PC, so
  // immediately opening a finished tile needs no second transfer.
  let recent: { key: string; data: Blob } | undefined
  let running = false
  async function pump() {
    if (running) return
    running = true
    try {
      for (const [key, job] of jobs) {
        const { item, controller: { signal } } = job
        let result: Blob | null = null
        let reason: string | undefined
        try {
          const target = { workspaceId, paneId, generation }
          if (item.small) result = await readThumbnail(client, target, item, signal)
          else {
            const data = await readMedia(client, target, item, signal, () => {}, UNASKED_BYTES)
            result = await thumbnail(data, signal)
            if (!signal.aborted) recent = { key, data }
          }
        } catch (error) { reason = previewReason(error) }
        if (signal.aborted) continue
        jobs.delete(key)
        if (result) {
          if (cache.size >= 48) cache.delete(cache.keys().next().value!)
          cache.set(key, result)
        }
        for (const listener of job.listeners) listener(result, reason)
      }
    } finally {
      running = false
    }
  }
  return {
    original(item: MediaRef) {
      return recent?.key === stamp(item) ? recent.data : undefined
    },
    prune(list: MediaRef[]) {
      const current = new Set(list.map(stamp))
      if (recent && !current.has(recent.key)) recent = undefined
      for (const key of cache.keys()) if (!current.has(key)) cache.delete(key)
    },
    subscribe(item: MediaRef, listener: Listener) {
      const key = stamp(item)
      const cached = cache.get(key)
      if (cached) {
        listener(cached)
        return
      }
      const job = jobs.get(key) ?? { item, controller: new AbortController(), listeners: new Set<Listener>() }
      jobs.set(key, job)
      job.listeners.add(listener)
      void pump()
      return () => {
        job.listeners.delete(listener)
        if (!job.listeners.size && jobs.get(key) === job) {
          jobs.delete(key)
          job.controller.abort()
        }
      }
    },
  }
}
