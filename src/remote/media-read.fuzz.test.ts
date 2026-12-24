import * as fc from 'fast-check'
import { describe, expect } from 'vitest'
import type { Client } from '../../remote/web/client'
import { readMedia, readThumbnail } from '../../remote/web/media-read'
import { fuzz, hostileJson, toBase64 } from '../../tests/fuzz'
import { MEDIA_CHUNK_BYTES, MEDIA_SMALL_CHUNK_BYTES, MEDIA_THUMB_BYTES, type MediaChunk, type MediaRef, type Request, type Response } from './protocol'

const TARGET = { workspaceId: 'w', paneId: 'p', generation: 'g' }
const signal = new AbortController().signal

/** Sizes around the chunk borders, where an off-by-one would show. */
const size = fc.tuple(fc.constantFrom(0, MEDIA_SMALL_CHUNK_BYTES, MEDIA_CHUNK_BYTES, 2 * MEDIA_CHUNK_BYTES), fc.integer({ min: -3, max: 5 }))
  .map(([base, extra]) => Math.max(1, base + extra))
const file = fc.record({ size, fill: fc.nat(255), small: fc.boolean(), known: fc.boolean() }).map(({ size, fill, small, known }) => {
  const bytes = new Uint8Array(size)
  for (let i = 0; i < size; i++) bytes[i] = i * 31 + (i >> 8) + fill
  const item: MediaRef = { id: 'm', name: 'a.png', kind: 'image', shownAt: 0, ...(small && { small }), ...(known && { bytes: size }) }
  return { bytes, item }
})

/** A PC serving `bytes`; `tamper` may change the reply with that number. */
function pc(bytes: Uint8Array, tamper?: (chunk: MediaChunk, reply: number) => unknown) {
  let replies = 0
  const version = `1:${bytes.length}:${'a'.repeat(64)}`
  const request = async ({ offset = 0, length = MEDIA_CHUNK_BYTES }: Omit<Request, 'id'>): Promise<Response> => {
    const honest = { mime: 'image/png', size: bytes.length, version, data: toBase64(bytes.subarray(offset, offset + length)) }
    const chunk = tamper ? tamper(honest, replies) : honest
    replies++
    return { id: 'r', chunk: chunk as MediaChunk }
  }
  return { client: { request } as unknown as Client, replies: () => replies }
}

describe('media from the PC (fuzz)', () => {
  fuzz('a file arrives byte for byte, whatever its size', fc.asyncProperty(file, async ({ bytes, item }) => {
    const progress: number[] = []
    const blob = await readMedia(pc(bytes).client, TARGET, item, signal, (fraction) => progress.push(fraction))
    expect(toBase64(new Uint8Array(await blob.arrayBuffer()))).toBe(toBase64(bytes))
    expect(progress).toEqual([...progress].sort((a, b) => a - b))
    expect(progress.at(-1)).toBe(1)
  }), 5)

  const edit = fc.oneof(
    fc.constantFrom<Partial<Record<keyof MediaChunk, (chunk: MediaChunk) => unknown>>>(
      { data: (c) => c.data.slice(4) },
      { data: (c) => `${c.data}AAAA` },
      { data: (c) => ` ${c.data.slice(1)}` },
      { data: () => '' },
      { size: (c) => c.size + 1 },
      { size: (c) => c.size - 1 },
      { version: (c) => c.version.replace('1:', '2:').replace(/a$/, '!') },
      { version: (c) => `${c.version}\n` },
      { mime: () => 'image/svg+xml' },
      { mime: () => 'text/html' },
    ),
    fc.tuple(fc.constantFrom<keyof MediaChunk>('data', 'size', 'version', 'mime'), hostileJson)
      // Text that happens to be base64 may be a well-formed chunk.
      .filter(([key, junk]) => key !== 'data' || typeof junk !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(junk))
      .map(([key, junk]) => ({ [key]: () => junk })),
  )
  fuzz('one malformed reply rejects the whole file and ends the read', fc.asyncProperty(file, edit, fc.nat(3), async ({ bytes, item }, change, at) => {
    let changed = -1
    const server = pc(bytes, (chunk, reply) => {
      if (reply !== at) return chunk
      changed = reply
      return { ...chunk, ...Object.fromEntries(Object.entries(change).map(([key, make]) => [key, make(chunk)])) }
    })
    const read = readMedia(server.client, TARGET, item, signal, () => {})
    const outcome = await read.then(() => 'read', () => 'refused')
    expect(outcome).toBe(changed < 0 ? 'read' : 'refused')
    if (changed >= 0) expect(server.replies()).toBe(at + 1)
  }), 5)

  fuzz('a preview is a small, well-formed WebP or nothing', fc.asyncProperty(
    fc.oneof(
      fc.record({ mime: fc.constantFrom('image/webp', 'image/png', 'text/html'), data: fc.oneof(fc.base64String(), fc.string()) }),
      fc.integer({ min: MEDIA_THUMB_BYTES - 2, max: MEDIA_THUMB_BYTES + 2 }).map((n) => ({ mime: 'image/webp', data: toBase64(new Uint8Array(n)) })),
      hostileJson,
    ),
    async (thumb) => {
      const client = { request: async () => ({ id: 'r', thumb }) } as unknown as Client
      const blob = await readThumbnail(client, TARGET, { id: 'm', name: 'a', kind: 'image', shownAt: 0 }, signal).catch(() => undefined)
      const { mime, data } = (thumb ?? {}) as { mime?: unknown; data?: unknown }
      const bytes = typeof data === 'string' && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data) ? atob(data) : ''
      const good = mime === 'image/webp' && bytes.length > 0 && bytes.length <= MEDIA_THUMB_BYTES && btoa(bytes) === data
      expect(blob?.size).toBe(good ? bytes.length : undefined)
      if (blob) expect(blob.type).toBe('image/webp')
    },
  ), 2)
})
