import { remoteRecentSessions, remoteRecentThread } from '@/tauri/remote'
import { test, vi, expect, describe, beforeEach, afterEach } from 'vitest'
import { channel, importSecret, random } from './channel'
import type { Request } from './protocol'
const native = vi.hoisted(() => ({
  save: '',
  calls: [] as string[],
  before: vi.fn<(_value?: string) => Promise<void>>(),
  catalog: vi.fn(),
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (_command: string, args?: { save: string }) => {
    if (_command === 'remote_catalog') return native.catalog(args)
    const snapshot = native.save
    await native.before(args?.save)
    if (!args) return snapshot
    native.save = args.save
    return native.save
  },
}))
import { writeClipboard } from '@/tauri/clipboard'
import { openUrl } from '@/tauri/opener'
vi.mock('@/tauri/clipboard', () => ({ writeClipboard: vi.fn() }))
vi.mock('@/tauri/opener', () => ({ openUrl: vi.fn() }))
vi.mock('./api', () => ({
  clearRecent: vi.fn(),
  execute: async (q: Request) => {
    native.calls.push(q.op)
    if (q.op === 'workspace.list')
      return { id: q.id, workspaces: [{ id: 'w', panes: [{ id: 'p', generation: 'new' }] }] }
    if (q.op === 'pane.read') return { id: q.id, output: 'live' }
    return { id: q.id }
  },
}))
import { clearRecent } from './api'
import { startRemote, login, copyLogin, enable, disable, revoke, useRemote, pair, confirmPhone, disconnect, resume } from './desktop'


class FakeSocket {
  static latest: FakeSocket
  frames: string[] = []
  readyState = 1
  bufferedAmount = 0
  onclose = () => {}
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
    this.onclose()
  }
}
test('desktop waits for confirmation, rotates the QR key and rejects duplicate commands', async () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    const previous = FakeSocket.latest
    await startRemote()
    expect(FakeSocket.latest).toBe(previous)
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
    vi.mocked(clearRecent).mockClear()
    ws.message('left')
    expect(clearRecent).toHaveBeenCalledOnce()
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

test('QR expiry ends an unfinished handshake before another QR can be used', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    const previous = FakeSocket.latest
    await startRemote()
    expect(FakeSocket.latest).toBe(previous)
    await enable()
    const ws = FakeSocket.latest
    ws.message('online')
    pair()
    const secret = useRemote.getState().qr.split('.').at(-1)!
    vi.advanceTimersByTime(119000)
    ws.message('joined')
    const nonce = random()
    const link = await channel(await importSecret(secret), ws.frames.at(-1)!, nonce, false)
    ws.message('data', nonce)
    const hello = await link.seal({ id: 'hello', replacement: random() })
    vi.advanceTimersByTime(1000)
    expect(ws.readyState).toBe(3)
    pair()
    const qr = useRemote.getState().qr
    expect(qr).toBeTruthy()
    expect(qr).not.toContain(secret)
    ws.message('data', hello)
    confirmPhone()
    expect(useRemote.getState()).toMatchObject({ pending: false, paired: false, qr })
  } finally {
    await disable()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

test('local disconnect pauses access while network loss retries automatically', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    const secret = random()
    native.save = JSON.stringify({ id: random(), token: random(), secret })
    await startRemote()
    const ws = FakeSocket.latest
    ws.message('online')
    ws.message('joined')
    const nonce = random()
    const link = await channel(await importSecret(secret), ws.frames.at(-1)!, nonce, false)
    ws.message('data', nonce)
    ws.message('data', await link.seal({ id: 'hello' }))
    await vi.waitFor(() => expect(ws.frames.length).toBe(2))
    expect(useRemote.getState().connected).toBe(true)
    disconnect()
    vi.advanceTimersByTime(90000)
    expect(ws.readyState).toBe(3)
    expect(FakeSocket.latest).toBe(ws)
    expect(useRemote.getState()).toMatchObject({ paused: true, paired: true, connected: false })
    resume()
    const next = FakeSocket.latest
    expect(next).not.toBe(ws)
    next.message('online')
    next.close()
    vi.advanceTimersByTime(2000)
    expect(FakeSocket.latest).not.toBe(next)
    expect(useRemote.getState().paused).toBe(false)
  } finally {
    await disable()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

test('stale watch receives inventory only, fresh live output carries its generation', async () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  native.calls = []
  try {
    const secret = random()
    native.save = JSON.stringify({ id: random(), token: random(), secret })
    await startRemote()
    const ws = FakeSocket.latest
    ws.message('online')
    ws.message('joined')
    const nonce = random()
    const link = await channel(await importSecret(secret), ws.frames.at(-1)!, nonce, false)
    ws.message('data', nonce)
    ws.message('data', await link.seal({ id: 'hello' }))
    const watch = { op: 'watch', workspaceId: 'w', paneId: 'p', text: 'live' }
    ws.message('data', await link.seal({ ...watch, id: 'old', generation: 'old' }))
    await vi.waitFor(() => expect(ws.frames.length).toBeGreaterThanOrEqual(4))
    ws.message('data', await link.seal({ ...watch, id: 'new', generation: 'new' }))
    await vi.waitFor(() => expect(ws.frames.length).toBeGreaterThanOrEqual(7))
    const events = []
    for (const frame of ws.frames.slice(1)) events.push(await link.open(frame))
    expect(native.calls.filter((op) => op === 'pane.read')).toHaveLength(1)
    expect(events).toContainEqual(expect.objectContaining({ target: 'w/p', generation: 'new', output: 'live' }))
  } finally {
    native.calls = []
    await disable()
    vi.unstubAllGlobals()
  }
})

function holdNextOperation() {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  native.before.mockImplementationOnce(() => gate)
  return release
}

async function pendingApproval() {
  native.save = JSON.stringify({ id: random(), token: random() })
  await startRemote()
  const ws = FakeSocket.latest
  ws.message('online')
  pair()
  const key = useRemote.getState().qr.split('.').at(-1)!
  ws.message('joined')
  const nonce = random()
  const phone = await channel(await importSecret(key), ws.frames.at(-1)!, nonce, false)
  ws.message('data', nonce)
  ws.message('data', await phone.seal({ id: 'hello', replacement: random() }))
  await vi.waitFor(() => expect(useRemote.getState().pending).toBe(true))
  native.before.mockClear()
  return ws
}

test.each(['blocked', 'bad JSON', 'invalid secret', 'invalid token'])(
  'startup fails closed for %s',
  async (scenario) => {
    vi.stubGlobal('WebSocket', FakeSocket)
    const previous = FakeSocket.latest
    try {
      native.save = JSON.stringify({ id: random(), token: scenario === 'invalid token' ? 'x' : random(), secret: scenario === 'invalid secret' ? null : random() })
      if (scenario === 'bad JSON') native.save = '{'
      if (scenario === 'blocked') native.before.mockRejectedValueOnce(Error())
      await startRemote()
      expect(FakeSocket.latest).toBe(previous)
      expect(useRemote.getState()).toMatchObject({ enabled: false, paired: false, status: 'Unavailable or blocked by administrator' })
    } finally {
      await disable()
      vi.unstubAllGlobals()
    }
  },
)

test('disable invalidates a delayed startup read of a paired device', async () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  const previous = FakeSocket.latest
  const release = holdNextOperation()
  try {
    native.save = JSON.stringify({ id: random(), token: random(), secret: random() })
    const starting = startRemote()
    const removing = disable()
    release()
    await Promise.all([starting, removing])
    expect(FakeSocket.latest).toBe(previous)
    expect(useRemote.getState()).toMatchObject({ enabled: false, paired: false })
  } finally {
    release()
    await disable()
    vi.unstubAllGlobals()
  }
})

test.each(['revoke', 'disable', 'revoked'])('approval write is serialized before %s', async (action) => {
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    const ws = await pendingApproval()
    const release = holdNextOperation()
    try {
      confirmPhone()
      confirmPhone()
      await vi.waitFor(() => expect(native.before).toHaveBeenCalledTimes(1))
      const done = action === 'revoked' ? ws.message('revoked') : action === 'disable' ? disable() : revoke()
      expect(ws.readyState).toBe(3)
      expect(useRemote.getState()).toMatchObject({ connected: false, paired: false, pending: false, savingPair: false })
      expect(native.before).toHaveBeenCalledTimes(1)
      release()
      await done
      await vi.waitFor(() => expect(native.before).toHaveBeenCalledTimes(2))
      expect(ws.frames).toHaveLength(1)
      if (action === 'revoke') expect(JSON.parse(native.save).secret).toBeUndefined()
      else expect(native.save).toBe('')
    } finally {
      release()
    }
  } finally {
    await disable()
    vi.unstubAllGlobals()
  }
})

test('a new peer cannot authenticate with an approval still waiting for storage', async () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    const ws = await pendingApproval()
    const unpaired = native.save
    const release = holdNextOperation()
    try {
      confirmPhone()
      await vi.waitFor(() => expect(native.before).toHaveBeenCalledTimes(1))
      expect(useRemote.getState()).toMatchObject({ paired: false, savingPair: true })
      pair()
      expect(useRemote.getState().qr).toBe('')
      ws.message('left')
      ws.message('joined')
      ws.message('data', random())
      await vi.waitFor(() => expect(ws.readyState).toBe(3))
      expect(useRemote.getState().connected).toBe(false)
    } finally {
      release()
    }
    await vi.waitFor(() => {
      expect(native.before).toHaveBeenCalledTimes(2)
      expect(native.save).toBe(unpaired)
    })
    expect(useRemote.getState()).toMatchObject({ enabled: true, paired: false, connected: false, savingPair: false })
    pair()
    expect(useRemote.getState().qr).toBeTruthy()
  } finally {
    await disable()
    vi.unstubAllGlobals()
  }
})

test('network loss cancels a pending confirmation', async () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    const ws = await pendingApproval()
    ws.close()
    confirmPhone()
    expect(useRemote.getState()).toMatchObject({ pending: false, paired: false, connected: false })
    expect(native.before).not.toHaveBeenCalled()
  } finally {
    await disable()
    vi.unstubAllGlobals()
  }
})

test('failed approval save disables access and deletes credentials', async () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    const ws = await pendingApproval()
    native.before.mockRejectedValueOnce(Error())
    confirmPhone()
    await vi.waitFor(() => expect(native.save).toBe(''))
    expect(ws.readyState).toBe(3)
    expect(useRemote.getState()).toMatchObject({ paired: false, enabled: false })
  } finally {
    await disable()
    vi.unstubAllGlobals()
  }
})

test('failed revoke and removal warn the user and close access', async () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    native.save = JSON.stringify({ id: random(), token: random(), secret: random() })
    await startRemote()
    native.before.mockRejectedValueOnce(Error()).mockRejectedValueOnce(Error())
    await revoke()
    expect(useRemote.getState()).toMatchObject({
      enabled: false, paired: false, status: 'Credential removal failed. Revoke this PC on the website.',
    })
    expect(FakeSocket.latest.readyState).toBe(3)
  } finally {
    await disable()
    vi.unstubAllGlobals()
  }
})

test('revoke during enrollment cannot persist an unregistered device', async () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    await startRemote()
    await enable()
    const ws = FakeSocket.latest
    await revoke()
    ws.message('online')
    expect(native.save).toBe('')
    expect(useRemote.getState()).toMatchObject({ enabled: false, code: '' })
  } finally {
    await disable()
    vi.unstubAllGlobals()
  }
})

test('catalog wrappers request one profile and use untagged list and preview responses', async () => {
  const folder = 'fixture'
  const agentId = 'codex'
  const accountId = 'test'
  const sessionId = '018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e6f'
  const row = { sessionId, title: 'Hello', updatedAtMs: 42 }
  const preview = { found: true, truncated: false, messages: [{ role: 'user', text: 'Hello' }] }
  native.catalog.mockResolvedValueOnce([row]).mockResolvedValueOnce(preview)
  expect(await remoteRecentSessions(folder, agentId, accountId)).toEqual([row])
  expect(native.catalog).toHaveBeenLastCalledWith({ folder, agentId, accountId })
  expect(await remoteRecentThread(folder, agentId, sessionId, accountId)).toEqual(preview)
  expect(native.catalog).toHaveBeenLastCalledWith({ folder, agentId, sessionId, accountId })
})

describe('desktop sign-in link', () => {
  beforeEach(async () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeSocket)
    await startRemote()
    await enable()
  })
  afterEach(async () => {
    await disable()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  test('copies the same complete enrollment URL as the default browser action', async () => {
    const ws = FakeSocket.latest
    ws.onopen()
    const { enroll } = JSON.parse(ws.frames[0])
    await copyLogin()
    expect(openUrl).not.toHaveBeenCalled()
    expect(useRemote.getState().signInNotice).toBe('Sign-in link copied.')
    await login()
    const copied = vi.mocked(writeClipboard).mock.calls[0][0]
    expect(copied === 'https://swarmterm.rudelbruder.de/#enroll=' + enroll).toBe(true)
    expect(vi.mocked(openUrl).mock.calls[0][0] === copied).toBe(true)
    expect(JSON.stringify(useRemote.getState()).includes(enroll)).toBe(false)
    ws.message('online')
    vi.advanceTimersByTime(180000)
    expect(useRemote.getState()).toMatchObject({ enabled: true, code: '', signInNotice: '' })
  })

  test('copy and open failures display safe alternatives without echoing native errors', async () => {
    vi.mocked(writeClipboard).mockRejectedValueOnce(Error('private'))
    await copyLogin()
    expect(useRemote.getState().signInNotice).toMatch(/^Could not copy/)
    expect(useRemote.getState().signInNotice).not.toContain('private')
    expect(openUrl).not.toHaveBeenCalled()
    vi.mocked(openUrl).mockRejectedValueOnce(Error('private'))
    await login()
    expect(useRemote.getState().signInNotice).toMatch(/^Could not open/)
    expect(useRemote.getState().signInNotice).not.toContain('private')
    await copyLogin()
    expect(useRemote.getState().signInNotice).toBe('Sign-in link copied.')
  })

  test('expired or disabled enrollment cannot be opened or copied', async () => {
    vi.setSystemTime(Date.now() + 180000)
    await login()
    await copyLogin()
    expect(openUrl).not.toHaveBeenCalled()
    expect(writeClipboard).not.toHaveBeenCalled()
    expect(useRemote.getState().signInNotice).toContain('expired')
    expect(useRemote.getState().code).toBe('')
  })

  test('a registration accepted before expiry survives the gap between desktop polls', async () => {
    const first = FakeSocket.latest
    first.onopen()
    const { id, token } = JSON.parse(first.frames[0])
    vi.advanceTimersByTime(179000)
    first.message('pending')
    first.close()
    vi.advanceTimersByTime(1000)
    const check = FakeSocket.latest
    check.onopen()
    expect(check.frames[0] === JSON.stringify({ id, token })).toBe(true)
    expect(useRemote.getState()).toMatchObject({ code: '', checkingRegistration: true })
    pair()
    expect(useRemote.getState().qr).toBe('')
    await copyLogin()
    await login()
    expect(writeClipboard).not.toHaveBeenCalled()
    expect(openUrl).not.toHaveBeenCalled()
    check.message('online')
    await vi.advanceTimersByTimeAsync(15000)
    expect(FakeSocket.latest === check).toBe(true)
    expect(useRemote.getState()).toMatchObject({ status: 'Online', checkingRegistration: false, signInNotice: '' })
    expect(JSON.parse(native.save).token === token).toBe(true)
  })

  test('a delayed socket open cannot send an expired enrollment, and the final check times out', () => {
    const delayed = FakeSocket.latest
    vi.setSystemTime(Date.now() + 180000)
    delayed.onopen()
    expect(delayed.frames).toHaveLength(0)
    const check = FakeSocket.latest
    check.onopen()
    expect('enroll' in JSON.parse(check.frames[0])).toBe(false)
    vi.advanceTimersByTime(10000)
    expect(check.readyState).toBe(3)
    expect(useRemote.getState()).toMatchObject({ enabled: false, status: 'Off', checkingRegistration: false })
  })

  test('the gateway can immediately reject an unregistered device after expiry', () => {
    vi.advanceTimersByTime(180000)
    FakeSocket.latest.message('revoked')
    expect(useRemote.getState()).toMatchObject({ enabled: false, status: 'Off' })
    expect(useRemote.getState().signInNotice).toContain('expired')
  })

  test('disable cancels the last check and ignores its late success after re-enabling', async () => {
    vi.advanceTimersByTime(180000)
    const check = FakeSocket.latest
    await disable()
    await enable()
    const next = useRemote.getState().code
    expect(next).toBeTruthy()
    check.message('online')
    await vi.advanceTimersByTimeAsync(15000)
    expect(native.save).toBe('')
    expect(useRemote.getState()).toMatchObject({ code: next, enabled: true, checkingRegistration: false })
  })

  test('late clipboard completion cannot overwrite a replacement enrollment', async () => {
    let finish!: () => void
    vi.mocked(writeClipboard).mockImplementationOnce(() => new Promise<void>((done) => { finish = done }))
    const pending = copyLogin()
    await disable()
    await enable()
    finish()
    await pending
    expect(useRemote.getState().signInNotice).toBe('')
    vi.advanceTimersByTime(180000)
    expect(useRemote.getState().signInNotice).toContain('expired')
  })
})
