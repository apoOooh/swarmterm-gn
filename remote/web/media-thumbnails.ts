import type { MediaRef } from '../../src/remote/protocol'
import type { Client } from './client'
import { readMedia } from './media-read'

export function stamp(m: MediaRef) {
  return JSON.stringify([m.id, m.name, m.kind, m.shownAt, m.bytes])
}

async function thumbnail(blob: Blob, kind: MediaRef['kind'], signal: AbortSignal) {
  signal.throwIfAborted()
  const source = document.createElement(kind === 'image' ? 'img' : 'video')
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
      if (source instanceof HTMLVideoElement) {
        source.playsInline = true
        source.muted = true
        source.preload = 'auto'
        source.onloadeddata = () => resolve()
      } else source.onload = () => resolve()
      source.src = url
    })
    signal.throwIfAborted()
    const [w, h] = source instanceof HTMLVideoElement
      ? [source.videoWidth, source.videoHeight] : [source.naturalWidth, source.naturalHeight]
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
    if (source instanceof HTMLVideoElement) source.load()
    URL.revokeObjectURL(url)
    canvas.width = 0
  }
}

type Listener = (result: Blob | null) => void
type Job = { item: MediaRef; listeners: Set<Listener>; controller: AbortController }

// One queue per keyed MediaScope. Only visible tiles subscribe. Removing
// the last listener (including opening the viewer) releases the full read.
// Retain at most one compressed frame per current pane entry.
export function thumbnails(client: Client, workspaceId: string, paneId: string, generation: string) {
  const cache = new Map<string, Blob>()
  const jobs = new Map<string, Job>()
  // Keep only the most recent verified original, bounded by readMedia's byte
  // limit, so immediately opening a finished tile needs no second transfer.
  let recent: { key: string; data: Blob } | undefined
  let running = false
  async function pump() {
    if (running) return
    running = true
    try {
      for (const [key, job] of jobs) {
        const { item, controller: { signal } } = job
        let result: Blob | null = null
        try {
          const data = await readMedia(client, { workspaceId, paneId, generation }, item, signal, () => {})
          result = await thumbnail(data, item.kind, signal)
          if (!signal.aborted) recent = { key, data }
        } catch { /* Notify just this tile, then continue. */ }
        if (signal.aborted) continue
        jobs.delete(key)
        if (result) cache.set(key, result)
        for (const listener of job.listeners) listener(result)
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
