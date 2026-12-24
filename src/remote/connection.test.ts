import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { channel, importSecret, random } from './channel'
import { notSent, type Request, type Response } from './protocol'

const native = vi.hoisted(() => ({
  save: '',
  read: vi.fn<() => void>(),
  log: [] as { event: string; [key: string]: unknown }[],
  input: [] as Record<string, unknown>[],
  execute: vi.fn<(q: Request, live: () => boolean) => Promise<Response>>(),
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (command: string, args?: { save?: string; line?: string }) => {
    if (command === 'diagnostics_remote_log') return void native.log.push(JSON.parse(args!.line!))
    if (command === 'diagnostics_remote_input_log') return void native.input.push(JSON.parse(args!.line!))
    if (args?.save !== undefined) native.save = args.save
    else native.read()
    return native.save
  },
}))
vi.mock('@/tauri/clipboard', () => ({ writeClipboard: vi.fn() }))
vi.mock('@/tauri/opener', () => ({ openUrl: vi.fn() }))
vi.mock('./api', () => ({ clearPeerCatalogs: vi.fn(), execute: native.execute }))
import { disable, startRemote, useRemote, wakeRemote } from './desktop'

class FakeSocket {
  static all: FakeSocket[] = []
  frames: string[] = []
  readyState = 1
  bufferedAmount = 0
  onclose = () => {}
  onopen = () => {}
  onmessage = (_e: { data: string }) => {}
  constructor() {
    FakeSocket.all.push(this)
  }
  message(kind: string, more: object = {}) {
    this.onmessage({ data: JSON.stringify({ kind, ...more }) })
  }
  send(frame: string) {
    this.frames.push(frame)
  }
  close() {
    this.readyState = 3
    this.onclose()
  }
}
const latest = () => FakeSocket.all.at(-1)!
const sockets = () => FakeSocket.all.length
const inventory: Response = { id: 'inventory', workspaces: [] }

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', FakeSocket)
  FakeSocket.all = []
  native.log = []
  native.input = []
  native.read.mockReset()
  native.execute.mockReset().mockImplementation(async (q) => q.op === 'workspace.list' ? inventory : { id: q.id })
})
afterEach(async () => {
  await disable()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function online(beats = true) {
  const secret = random()
  native.save = JSON.stringify({ id: random(), token: random(), secret })
  await startRemote()
  latest().message('online', beats ? { beats } : {})
  return secret
}

// A paired phone on the current socket. Replies are read in channel order.
async function phone(beats = true) {
  const secret = await online(beats)
  const ws = latest()
  ws.message('joined')
  const nonce = random()
  const link = await channel(await importSecret(secret), ws.frames.at(-1)!, nonce, false)
  ws.message('data', { value: nonce })
  ws.message('data', { value: await link.seal({ id: 'hello' }) })
  const replies: Response[] = []
  let read = ws.frames.length
  async function receive(count: number) {
    await vi.waitFor(async () => {
      while (read < ws.frames.length) {
        const frame = ws.frames[read++]
        if (!frame.startsWith('{')) replies.push(await link.open(frame))
      }
      expect(replies.length).toBeGreaterThanOrEqual(count)
    })
    return replies
  }
  await receive(1)
  expect(replies).toEqual([{ id: 'ready' }])
  const send = async (q: object) => ws.message('data', { value: await link.seal(q) })
  return { ws, send, receive }
}
const reply = (replies: Response[], id: string) => replies.find((r) => r.id === id)
const hang = () => new Promise<never>(() => {})

test('a search for every key stroke never restarts the connection, only the latest one waits', async () => {
  const { ws, send, receive } = await phone()
  const finish: (() => void)[] = []
  const searched: string[] = []
  native.execute.mockImplementation((q) => {
    searched.push(q.text!)
    return new Promise((resolve) => finish.push(() => resolve({ id: q.id, matches: [] })))
  })
  for (let i = 0; i < 12; i++) await send({ id: 's' + i, op: 'file.search', text: 'q' + i })
  const replies = await receive(11)
  expect(ws.readyState).toBe(1)
  expect(searched).toEqual(['q0'])
  finish[0]()
  await vi.waitFor(() => expect(searched).toEqual(['q0', 'q11']))
  finish[1]()
  await receive(13)
  expect(reply(replies, 's5')?.error).toMatch(/newer search/)
  expect(reply(replies, 's11')?.matches).toEqual([])
})

test('a stuck history read fails alone while messages keep working', async () => {
  const { ws, send, receive } = await phone(false)
  native.execute.mockImplementation((q) => q.op === 'thread.get' ? hang() : Promise.resolve({ id: q.id, note: 'sent' }))
  await send({ id: 'read', op: 'thread.get' })
  await send({ id: 'message', op: 'prompt.send', text: 'private words' })
  expect(reply(await receive(2), 'message')?.note).toBe('sent')
  await vi.advanceTimersByTimeAsync(30000)
  expect(reply(await receive(3), 'read')?.error).toMatch(/took too long/)
  expect(ws.readyState).toBe(1)
  expect(native.log).toContainEqual(expect.objectContaining({ event: 'slow_request', op: 'thread.get', result: 'timeout' }))
  expect(JSON.stringify(native.log)).not.toContain('private')
})

test('a stuck message loses its permission to act and never starts the ones the phone gave up on', async () => {
  const { ws, send, receive } = await phone(false)
  const started: string[] = []
  let permitted = () => true
  native.execute.mockImplementation((q, live) => {
    started.push(q.id)
    if (q.id !== 'stuck') return Promise.resolve({ id: q.id })
    permitted = live
    return hang()
  })
  await send({ id: 'stuck', op: 'prompt.send' })
  await send({ id: 'stale', op: 'prompt.send' })
  await send({ id: 'key', op: 'menu.key' })
  // Requests are read in order: this reply proves all three arrived before the clock jumps.
  await send({ id: 'probe', op: 'thread.get' })
  await receive(2)
  expect(started).toEqual(['stuck', 'probe'])
  expect(permitted()).toBe(true)
  await vi.advanceTimersByTimeAsync(30000)
  expect(permitted()).toBe(false)
  const replies = await receive(5)
  // Only what never started is proven unsent.
  expect(reply(replies, 'stale')?.error).toMatch(/^Not sent\. The PC is busy/)
  expect(reply(replies, 'key')?.error).toMatch(/^No key sent\. The PC is busy/)
  expect(reply(replies, 'stale')?.delivery).toBe('unsent')
  expect(reply(replies, 'stuck')?.delivery).toBe('unknown')
  expect(notSent(reply(replies, 'stale')?.error)).toBe(true)
  expect(reply(replies, 'stuck')?.error).toMatch(/took too long/)
  expect(notSent(reply(replies, 'stuck')?.error)).toBe(false)
  expect(native.input).toEqual([
    { op: 'prompt.send', reason: 'lane', check: 'busy' }, { op: 'menu.key', reason: 'lane', check: 'busy' },
    { op: 'prompt.send', reason: 'lane', check: 'timeout' },
  ])
  await send({ id: 'next', op: 'prompt.send' })
  await receive(6)
  expect(started).toEqual(['stuck', 'probe', 'next'])
  expect(ws.readyState).toBe(1)
})

test('work left behind by an answered request may finish until the phone leaves', async () => {
  const { ws, send, receive } = await phone(false)
  const left: (() => boolean)[] = []
  native.execute.mockImplementation(async (q, live) => {
    left.push(live)
    return { id: q.id }
  })
  // A queued account switch, or a close that waits for a click on the PC.
  await send({ id: 'switch', op: 'account.switch' })
  await send({ id: 'close', op: 'pane.close' })
  await receive(3)
  await vi.advanceTimersByTimeAsync(60000)
  expect(left.map((live) => live())).toEqual([true, true])
  ws.message('left')
  expect(left.map((live) => live())).toEqual([false, false])
})

test('a request waiting for its turn is refused after 10 seconds, not when the lane is free', async () => {
  const { send, receive } = await phone(false)
  native.execute.mockImplementation((q) => q.id === 'slow' ? hang() : Promise.resolve({ id: q.id }))
  await send({ id: 'slow', op: 'thread.get' })
  await send({ id: 'next', op: 'tool.get' })
  // Requests are decrypted in order, so its answer proves the others arrived.
  await send({ id: 'marker', op: 'file.search' })
  await receive(2)
  await vi.advanceTimersByTimeAsync(10000)
  expect(reply(await receive(3), 'next')?.error).toMatch(/PC is busy/)
})

test('too many queued writes are refused one by one', async () => {
  const { ws, send, receive } = await phone()
  native.execute.mockImplementation(hang)
  for (let i = 0; i < 12; i++) await send({ id: 'w' + i, op: 'pane.create' })
  const replies = await receive(4)
  expect(replies.slice(1).map((r) => r.id)).toEqual(['w9', 'w10', 'w11'])
  expect(ws.readyState).toBe(1)
})

test('a failing inventory keeps the session and recovers on a later poll', async () => {
  const { ws, send, receive } = await phone(false)
  native.execute.mockRejectedValueOnce(Error('private')).mockRejectedValueOnce(Error('private'))
  await send({ id: 'watch', op: 'watch' })
  await receive(2)
  await vi.advanceTimersByTimeAsync(2500)
  const replies = await receive(3)
  expect(replies.at(-1)).toMatchObject({ event: 'workspace.changed' })
  expect(ws.readyState).toBe(1)
  expect(native.log.filter((x) => x.event === 'watch_failed')).toHaveLength(1)
})

test('a transcript read that never returns leaves the inventory current and is reported', async () => {
  const { ws, send, receive } = await phone(false)
  let name = 'one'
  let reads = 0
  native.execute.mockImplementation(async (q) => {
    if (q.op === 'thread.get') { reads++; return hang() }
    return { id: q.id, workspaces: [{ id: 'w', name, saved: false, panes: [
      { id: 'p', name: 'p', agent: 'codex', status: 'idle', generation: 'g', history: true },
    ] }] }
  })
  await send({ id: 'watch', op: 'watch', workspaceId: 'w', paneId: 'p', generation: 'g', text: 'chat' })
  await receive(3)
  name = 'two'
  await vi.advanceTimersByTimeAsync(2000)
  expect((await receive(4)).at(-1)?.workspaces?.[0].name).toBe('two')
  await vi.advanceTimersByTimeAsync(31000)
  expect((await receive(5)).at(-1)).toMatchObject({ target: 'w/p', generation: 'g', error: expect.any(String) })
  expect(reads).toBe(1)
  expect(ws.readyState).toBe(1)
  // It asks again now and then, but never piles up lost reads.
  await vi.advanceTimersByTimeAsync(31000)
  expect(reads).toBe(2)
  await vi.advanceTimersByTimeAsync(300000)
  expect(reads).toBe(3)
})

test('a transcript read recovers after one was lost, whose late answer is ignored', async () => {
  const { send, receive } = await phone(false)
  const reads: ((text: string) => void)[] = []
  native.execute.mockImplementation((q) => {
    if (q.op !== 'thread.get') return Promise.resolve({ id: q.id, workspaces: [{ id: 'w', name: 'w', saved: false, panes: [
      { id: 'p', name: 'p', agent: 'codex', status: 'idle', generation: 'g', history: true },
    ] }] })
    return new Promise((resolve) => reads.push((text) =>
      resolve({ id: q.id, page: { found: true, truncated: false, messages: [{ role: 'user', text, key: 'k' }] } })))
  })
  await send({ id: 'watch', op: 'watch', workspaceId: 'w', paneId: 'p', generation: 'g', text: 'chat' })
  await receive(3)
  await vi.advanceTimersByTimeAsync(33000)
  expect((await receive(4)).at(-1)?.error).toBeTruthy()
  await vi.advanceTimersByTimeAsync(33000)
  expect(reads).toHaveLength(2)
  reads[1]('new')
  expect((await receive(5)).at(-1)?.page?.messages[0].text).toBe('new')
  reads[0]('old')
  await vi.advanceTimersByTimeAsync(5000)
  expect(JSON.stringify(await receive(5))).not.toContain('old')
})

test('content trouble is reported once while the inventory stays fine', async () => {
  const { ws, send, receive } = await phone(false)
  let version = 0
  native.execute.mockImplementation(async (q) => q.op === 'thread.get'
    ? { id: q.id, page: { found: true, truncated: false, messages: [{ role: 'user', text: ++version + 'x'.repeat(730001), key: 'k' }] } }
    : { id: q.id, workspaces: [{ id: 'w', name: 'w', saved: false, panes: [
      { id: 'p', name: 'p', agent: 'codex', status: 'idle', generation: 'g', history: true },
    ] }] })
  await send({ id: 'watch', op: 'watch', workspaceId: 'w', paneId: 'p', generation: 'g', text: 'chat' })
  await receive(3)
  await vi.advanceTimersByTimeAsync(12000)
  await vi.waitFor(() => expect(version).toBeGreaterThan(2))
  expect(native.log.filter((x) => x.event === 'watch_failed')).toEqual([expect.objectContaining({ part: 'content' })])
  expect(ws.readyState).toBe(1)
})

test('a slow uplink that still moves keeps the connection, a stopped one ends it', async () => {
  const { ws, send, receive } = await phone(false)
  ws.bufferedAmount = 3000000
  const started = (id: string) =>
    vi.waitFor(() => expect(native.execute).toHaveBeenCalledWith(expect.objectContaining({ id }), expect.anything()))
  await send({ id: 'slow', op: 'pane.read' })
  await started('slow')
  for (let i = 0; i < 6; i++) {
    await vi.advanceTimersByTimeAsync(10000)
    ws.bufferedAmount -= 200000
  }
  expect(ws.readyState).toBe(1)
  ws.bufferedAmount = 0
  await vi.advanceTimersByTimeAsync(200)
  await receive(2)
  ws.bufferedAmount = 3000000
  await send({ id: 'stopped', op: 'pane.read' })
  await started('stopped')
  await vi.advanceTimersByTimeAsync(21000)
  expect(ws.readyState).toBe(3)
  expect(native.log).toContainEqual(expect.objectContaining({ event: 'restart', reason: 'slow_client' }))
})

test('an oversized reply fails that request only', async () => {
  const { ws, send, receive } = await phone()
  native.execute.mockResolvedValueOnce({ id: 'big', output: 'x'.repeat(730001) })
  await send({ id: 'big', op: 'pane.read' })
  await send({ id: 'small', op: 'pane.read' })
  const replies = await receive(3)
  expect(reply(replies, 'big')?.error).toMatch(/Too large/)
  expect(reply(replies, 'small')).toEqual({ id: 'small' })
  expect(ws.readyState).toBe(1)
})

test('a long session is not cut after 5000 requests, and a repeated ID still is', async () => {
  const { ws, send, receive } = await phone(false)
  for (let i = 0; i < 5100; i++) {
    await send({ id: 'r' + i, op: 'media.read' })
    if (i % 5 === 4) await receive(i + 2)
  }
  await receive(5101)
  expect(ws.readyState).toBe(1)
  await send({ id: 'r5099', op: 'media.read' })
  await vi.waitFor(() => expect(ws.readyState).toBe(3))
  expect(native.log).toContainEqual(expect.objectContaining({ event: 'restart', reason: 'bad_request' }))
}, 60000)

test('the PC answers heartbeats and replaces a socket that went silent', async () => {
  await online()
  const ws = latest()
  for (let i = 0; i < 12; i++) {
    await vi.advanceTimersByTimeAsync(5000)
    ws.message('ping')
  }
  expect(sockets()).toBe(1)
  expect(ws.frames.filter((f) => f === '{"kind":"pong"}')).toHaveLength(12)
  await vi.advanceTimersByTimeAsync(27000)
  expect(ws.readyState).toBe(3)
  await vi.advanceTimersByTimeAsync(1500)
  expect(sockets()).toBe(2)
  expect(native.log).toContainEqual(expect.objectContaining({ event: 'closed', reason: 'silent' }))
})

test('a gateway without heartbeats is never judged silent', async () => {
  await online(false)
  await vi.advanceTimersByTimeAsync(600000)
  expect(sockets()).toBe(1)
  expect(latest().readyState).toBe(1)
})

test('a connection attempt that hangs is abandoned', async () => {
  native.save = JSON.stringify({ id: random(), token: random(), secret: random() })
  await startRemote()
  await vi.advanceTimersByTimeAsync(17000)
  expect(FakeSocket.all[0].readyState).toBe(3)
  expect(sockets()).toBe(2)
})

test('a long outage retries within 18 seconds, and at once when the network returns', async () => {
  await online()
  for (let i = 0; i < 8; i++) {
    const count = sockets()
    latest().close()
    await vi.advanceTimersByTimeAsync(18000)
    expect(sockets()).toBeGreaterThan(count)
  }
  latest().close()
  const count = sockets()
  wakeRemote()
  expect(sockets()).toBe(count + 1)
  // The abandoned timer must not open another socket.
  latest().message('online', { beats: true })
  await vi.advanceTimersByTimeAsync(10000)
  expect(sockets()).toBe(count + 1)
})

test('network return checks a live socket without replacing it', async () => {
  await online()
  const ws = latest()
  wakeRemote()
  expect(ws.frames.at(-1)).toBe('{"kind":"ping"}')
  ws.message('pong')
  await vi.advanceTimersByTimeAsync(10000)
  expect(sockets()).toBe(1)
  wakeRemote()
  await vi.advanceTimersByTimeAsync(12000)
  expect(sockets()).toBe(2)
})

test('network return replaces an attempt that began without a network', async () => {
  await online()
  latest().close()
  await vi.advanceTimersByTimeAsync(1500)
  expect(sockets()).toBe(2)
  wakeRemote()
  expect(sockets()).toBe(2)
  await vi.advanceTimersByTimeAsync(3000)
  wakeRemote()
  expect(FakeSocket.all[1].readyState).toBe(3)
  expect(sockets()).toBe(3)
  latest().message('online', { beats: true })
  latest().message('ping')
  await vi.advanceTimersByTimeAsync(10000)
  expect(sockets()).toBe(3)
})

test('a failed credential read at startup is retried', async () => {
  native.save = JSON.stringify({ id: random(), token: random(), secret: random() })
  native.read.mockImplementationOnce(() => { throw Error('sharing violation') })
  await startRemote()
  expect(sockets()).toBe(0)
  await vi.advanceTimersByTimeAsync(5000)
  expect(sockets()).toBe(1)
})

test('an administrator policy is final and named as such', async () => {
  native.read.mockImplementation(() => { throw 'Remote control disabled by your administrator (policy DisableRemoteControl).' })
  await startRemote()
  await vi.advanceTimersByTimeAsync(600000)
  expect(native.read).toHaveBeenCalledOnce()
  expect(useRemote.getState().status).toBe('Blocked by administrator')
})
