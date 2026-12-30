import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reduceReceipts } from '../../remote/web/receipts'
import { Client, noAnswer } from '../../remote/web/client'
import { clearUploads, resolveAttachments, upload } from './attachments'
import { ATTACHMENT_BYTES, ATTACHMENT_CHUNK_BYTES } from './protocol'
import type { FileTarget } from '@/tauri/remote-files'

vi.mock('@/tauri/remote-files', () => ({ saveAttachment: async () => 'saved.txt' }))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function fixture(serial = Promise.resolve(), seal = async () => 'frame') {
  const sent: number[] = []
  const state = {
    requests: new Map(), abandoned: new Set(), serial, link: { seal }, heard: Date.now(),
    socket: { readyState: 1, send: () => sent.push(Date.now()), close: vi.fn() },
    disconnected: vi.fn(),
  }
  const client: Client = Object.assign(Object.create(Client.prototype), state)
  return { client, sent, state }
}

describe('transfer delivery', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('window', globalThis)
  })
  afterEach(() => {
    clearUploads()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
  it('drops expired queued prompts before sealing', async () => {
    const gate = deferred<void>()
    const { client, sent } = fixture(gate.promise)
    const result = client.request({ op: 'prompt.send' })
    await vi.advanceTimersByTimeAsync(45000)
    gate.resolve()
    await vi.advanceTimersByTimeAsync(1)
    expect(sent).toHaveLength(0)
    expect(await result).toMatchObject({ delivery: 'unsent' })
  })
  it('keeps unsent watch timeouts eligible for resubscription', async () => {
    const gate = deferred<void>()
    const { client, sent } = fixture(gate.promise)
    const result = client.request({ op: 'watch' })
    await vi.advanceTimersByTimeAsync(45000)
    gate.resolve()
    await vi.advanceTimersByTimeAsync(1)
    expect(sent).toHaveLength(0)
    expect(await result).toMatchObject({ error: noAnswer, delivery: 'unsent' })
  })
  it('resets the channel if a prepared frame expires even before the timer runs', async () => {
    const gate = deferred<string>()
    const { client, state, sent } = fixture(Promise.resolve(), () => gate.promise)
    const result = client.request({ op: 'prompt.send' })
    await vi.advanceTimersByTimeAsync(1)
    vi.setSystemTime(Date.now() + 45000)
    gate.resolve('frame')
    await vi.advanceTimersByTimeAsync(1)
    expect(sent).toHaveLength(0)
    expect(state.disconnected).toHaveBeenCalled()
    expect(await result).toMatchObject({ delivery: 'unsent' })
  })
  it('marks transmitted prompts as uncertain after timeout', async () => {
    const { client, sent } = fixture()
    const result = client.request({ op: 'prompt.send' })
    await vi.advanceTimersByTimeAsync(45000)
    expect(sent).toHaveLength(1)
    expect(await result).toMatchObject({ delivery: 'unknown' })
  })
  it('matches attachments in extension order when delayed receipts have identical text', () => {
    const item = { id: Symbol(), origin: 'pane', key: 1, text: '', status: 'Delivery unknown' as const,
      files: ['shot.PNG', 'notes.txt'], after: '', started: 1 }
    const rows = reduceReceipts([item, { ...item, id: Symbol(), key: 2, files: ['notes.txt', 'shot.PNG'] }],
      { type: 'page', origin: 'pane', messages: [{ role: 'user', key: 'new',
        text: '"C:/Temp/swarmterm-phone-a/attachment.txt" "C:/Temp/swarmterm-phone-b/attachment.png"' }] })
    expect(rows.map(row => row.matched)).toEqual([undefined, 'new'])
  })
  it('does not claim either image when two uploads fit the same transcript row', () => {
    const item = { id: Symbol(), origin: 'pane', key: 1, text: '', status: 'Sent to pane' as const,
      files: ['one.png'], after: '', started: 1 }
    const rows = reduceReceipts([item, { ...item, id: Symbol(), key: 2, files: ['two.png'] }],
      { type: 'page', origin: 'pane', messages: [{ role: 'user', key: 'new',
        text: '"C:/Temp/swarmterm-phone-random/attachment.png"' }] })
    expect(rows.every(row => !row.matched)).toBe(true)
  })
  it('merges a Codex image into its preview once, keeping the nearest transcript boundary', () => {
    const handle = 'a'.repeat(64)
    const receipt = { id: Symbol(), origin: 'pane:g1', key: 1, text: '', status: 'Sending' as const,
      files: ['shot.PNG'], previews: [new File(['test'], 'shot.PNG')] }
    const sent = reduceReceipts([receipt], { type: 'submitted', id: receipt.id, origin: receipt.origin,
      after: 'anchor', started: 10000, imageHandle: handle })
    const anchor = { role: 'assistant' as const, text: 'ready', key: 'anchor' }
    const photo = { role: 'user' as const, key: 'photo', text: '[Image #1]', at: new Date(10100).toISOString(),
      codexImage: true as const, imageReceipt: handle }
    const page = { type: 'page' as const, origin: receipt.origin, messages: [anchor, photo] }
    const rows = reduceReceipts(sent, page)
    expect(rows[0]).toMatchObject({ status: 'In conversation', matched: 'photo', previews: receipt.previews })
    const second = { ...sent[0], id: Symbol(), key: 2, imageHandle: 'b'.repeat(64) }
    expect(reduceReceipts([...rows, second], page).map(r => r.matched)).toEqual(['photo', undefined])
    for (const messages of [[photo, anchor], [photo], [anchor, photo, { ...photo, key: 'duplicate' }]])
      expect(reduceReceipts(sent, { ...page, messages })[0].matched).toBeUndefined()
    expect(reduceReceipts(sent, { ...page, origin: 'pane:g2' })[0].matched).toBeUndefined()
    for (const patch of [
      { codexImage: undefined, imageReceipt: undefined }, { imageReceipt: undefined },
      { imageReceipt: 'b'.repeat(64) }, { codexImage: undefined }, { text: '[Image #2]' },
      { text: 'caption [Image #1]' }, { at: new Date(0).toISOString() }, { role: 'assistant' as const },
    ]) expect(reduceReceipts(sent, { ...page, messages: [anchor, { ...photo, ...patch }] })[0].matched).toBeUndefined()
    for (const patch of [{ text: 'caption' }, { files: ['notes.txt'] }, { files: ['a.jpg', 'b.jpg'] },
      { files: [], text: '[Image #1]' }, { after: undefined }, { imageHandle: undefined }])
      expect(reduceReceipts([{ ...sent[0], ...patch }], page)[0].matched).toBeUndefined()
    expect(reduceReceipts([...sent, { ...second, imageHandle: handle }], page).some(r => r.matched)).toBe(false)
  })
  it('retires only the acknowledged queue and still matches a later transcript', () => {
    const item = { id: Symbol(), origin: 'pane', key: 1, text: 'one', status: 'Queued in CLI' as const,
      files: [], after: '', started: 1, queuedId: 'q1' }
    const rows = reduceReceipts([item, { ...item, id: Symbol(), key: 2, text: 'two', queuedId: 'q2' }],
      { type: 'queues', live: new Map([['pane', 'q2']]) })
    expect(rows.map(row => row.status)).toEqual(['Sent to pane', 'Queued in CLI'])
    expect(reduceReceipts(rows, { type: 'page', origin: 'pane',
      messages: [{ role: 'user', text: 'one', key: 'new' }] })[0].status).toBe('In conversation')
  })
  it('evicts old attachment bytes without losing receipts or breaking the newest set', () => {
    const file = { name: 'shot.png', size: 8 * 1024 * 1024 } as File
    const item = { id: Symbol(), origin: 'pane', key: 1, text: '', status: 'Uploading' as const,
      files: [file.name], previews: [file] }
    const rows = reduceReceipts([item], { type: 'start', item: {
      ...item, id: Symbol(), key: 2, files: Array(4).fill(file.name), previews: Array(4).fill(file),
    } })
    expect(rows[0].previews).toBeUndefined()
    expect(rows[0].files).toEqual(['shot.png'])
    expect(rows[1].previews).toHaveLength(4)
    expect(item.previews).toHaveLength(1)
  })
  it('removes interrupted upload receipts and preserves uncertainty after submission', () => {
    const id = Symbol()
    const origin = 'pane'
    const rows = reduceReceipts([], { type: 'start', item: {
      id, origin, key: 1, text: 'a', files: ['a.txt'], status: 'Uploading',
    } })
    expect(reduceReceipts(rows, { type: 'stop', unsent: id })).toEqual([])
    const submitted = reduceReceipts(rows, { type: 'submitted', id, origin, started: Date.now() })
    expect(reduceReceipts(submitted, { type: 'stop' })[0].status).toBe('Delivery unknown')
  })
  it('marks both in-flight and queued tool reads as interrupted for reconnect', async () => {
    const { client, sent } = fixture()
    const active = client.request({ op: 'tool.get', detail: 'first' })
    const queued = client.request({ op: 'tool.get', detail: 'second' })
    await vi.advanceTimersByTimeAsync(1)
    client.close()
    expect(sent).toHaveLength(1)
    expect(await active).toMatchObject({ id: '', delivery: 'unknown' })
    expect(await queued).toMatchObject({ id: '', delivery: 'unsent' })
  })
  it('only signals submission after the prompt leaves the socket queue', async () => {
    const { client, sent } = fixture()
    const submitted = vi.fn()
    const upload = client.request({ op: 'attachment.upload' })
    const prompt = client.request({ op: 'prompt.send' }, submitted)
    await vi.advanceTimersByTimeAsync(1)
    client.close()
    expect(sent).toHaveLength(1)
    expect(submitted).not.toHaveBeenCalled()
    expect(await prompt).toMatchObject({ delivery: 'unsent' })
    expect(await upload).toMatchObject({ delivery: 'unknown' })

    const next = fixture().client
    const reply = next.request({ op: 'prompt.send' }, submitted)
    await vi.advanceTimersByTimeAsync(1)
    next.close()
    expect(submitted).toHaveBeenCalledOnce()
    expect(await reply).toMatchObject({ delivery: 'unknown' })
  })
  it('blocks mutations on a quiet PC', async () => {
    const { client, sent } = fixture()
    Object.assign(client, { quiet: true })
    expect(await client.request({ op: 'prompt.send' })).toMatchObject({ delivery: 'unsent' })
    expect(sent).toHaveLength(0)
  })
  it('shares the frame budget across uploads, media and thumbnails', async () => {
    const { client, sent } = fixture()
    for (let i = 0; i < 128; i++) {
      void client.request({ op: 'attachment.upload' })
      if (i % 5 === 0) void client.request({ op: i % 2 ? 'media.thumb' : 'media.read' })
    }
    await vi.advanceTimersByTimeAsync(10000)
    expect(sent).toHaveLength(154)
    for (const [i, time] of sent.entries()) if (i >= 34) expect(time - sent[i - 34]).toBeGreaterThanOrEqual(1000)
    client.close()
  })
  it('expires idle handles and caps even continuous progress', async () => {
    const chunk = { id: '', op: 'attachment.upload' as const, size: 1, name: 'a.txt', data: 'eA==', offset: 0 }
    const a = upload(chunk, 'pane').handle
    const b = upload(chunk, 'other').handle
    const resolve = (handle: string, scope: string) => resolveAttachments(
      { id: '', op: 'prompt.send', attachments: [handle] }, {} as FileTarget, scope, () => {})
    const size = ATTACHMENT_BYTES
    const data = btoa('x'.repeat(ATTACHMENT_CHUNK_BYTES))
    let handle: string | undefined
    for (let i = 0; i < 8; i++) {
      vi.advanceTimersByTime(4 * 60_000)
      handle = upload({ ...chunk, data, size, offset: i * ATTACHMENT_CHUNK_BYTES, handle }, 'pane').handle
      if (i === 1) await expect(resolve(b, 'other')).rejects.toThrow('expired')
    }
    await expect(resolve(a, 'pane')).rejects.toThrow('expired')
  })
  it('keeps four progressing files available beyond five minutes', async () => {
    const data = btoa('x'.repeat(ATTACHMENT_CHUNK_BYTES))
    const attachments = []
    for (let i = 0; i < 4; i++) {
      let handle: string | undefined
      for (let offset = 0; offset < ATTACHMENT_BYTES; offset += ATTACHMENT_CHUNK_BYTES) {
        handle = upload({ id: '', op: 'attachment.upload', offset, data, name: 'a.txt', handle,
          size: ATTACHMENT_BYTES }, 'pane').handle
        vi.advanceTimersByTime(600)
      }
      attachments.push(handle!)
    }
    await expect(resolveAttachments({ id: '', op: 'prompt.send', attachments }, {} as FileTarget,
      'pane', () => {})).resolves.toContain('saved.txt')
  })
})
