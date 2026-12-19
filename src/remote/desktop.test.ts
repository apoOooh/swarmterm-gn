import { test, vi, expect } from 'vitest'
import { channel, importSecret, random } from './channel'
import type { Request } from './protocol'
const native = vi.hoisted(() => ({ save: '', calls: [] as string[] }))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (_command: string, args?: { save: string }) => {
    if (args) native.save = args.save
    return native.save
  },
}))
vi.mock('@/tauri/opener', () => ({ openUrl: vi.fn() }))
vi.mock('./api', () => ({
  execute: async (q: Request) => {
    native.calls.push(q.op)
    return { id: q.id }
  },
}))
import { startRemote, enable, disable, useRemote, pair, confirmPhone } from './desktop'

class FakeSocket {
  static latest: FakeSocket
  frames: string[] = []
  readyState = 1
  bufferedAmount = 0
  onopen = () => {}
  onmessage = (_e: { data: string }) => {}
  constructor() {
    FakeSocket.latest = this
  }
  message(kind: string, value?: string) {
    this.onmessage({ data: JSON.stringify({ kind, value }) })
  }
  send(frame: string) {
    this.frames.push(frame)
  }
  close() {
    this.readyState = 3
  }
}
test('desktop waits for confirmation, rotates the QR key and rejects duplicate commands', async () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    await startRemote()
    expect(FakeSocket.latest).toBeUndefined()
    await enable()
    const ws = FakeSocket.latest
    ws.onopen()
    ws.message('online')
    pair()
    const secret = useRemote.getState().qr.split('.').at(-1)!
    expect(secret).toHaveLength(64)
    const replacement = random()
    async function hello(key: string) {
      ws.message('joined')
      const nonce = random()
      const link = await channel(await importSecret(key), ws.frames.at(-1)!, nonce, false)
      ws.message('data', nonce)
      ws.message('data', await link.seal({ id: 'hello', replacement }))
      return link
    }
    const link = await hello(secret)
    await vi.waitFor(() => expect(useRemote.getState().pending).toBe(true))
    expect(useRemote.getState().connected).toBe(false)
    expect(native.calls).toEqual([])
    expect(useRemote.getState().verification).toBe(replacement.slice(0, 8))
    confirmPhone()
    await vi.waitFor(() => expect(ws.frames.length).toBe(3))
    expect(await link.open(ws.frames[2])).toEqual({ id: 'paired' })
    expect(JSON.parse(native.save).secret).toBe(replacement)
    ws.message('left')
    const next = await hello(replacement)
    await vi.waitFor(() => expect(ws.frames.length).toBe(5))
    expect(await next.open(ws.frames[4])).toEqual({ id: 'ready' })
    const op = { id: random(), op: 'prompt.send' }
    ws.message('data', await next.seal(op))
    await vi.waitFor(() => expect(native.calls).toEqual(['prompt.send']))
    ws.message('data', await next.seal(op))
    await vi.waitFor(() => expect(ws.readyState).toBe(3))
    expect(native.calls).toEqual(['prompt.send'])
    await disable()
    expect(native.save).toBe('')
  } finally {
    vi.unstubAllGlobals()
  }
})
