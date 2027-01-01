import { version as desktopVersion } from '../../package.json'
import {
  remoteRecentSessions, remoteRecentThread, remoteRecentToolDetail, remoteThreadUpdate, remoteToolDetail,
} from '@/tauri/remote'
import { remoteSessionTitles } from '@/tauri/remote-titles'
import { test, vi, expect, describe, beforeEach, afterEach } from 'vitest'
import { channel, importSecret, random } from './channel'
import { stopDelivery } from './delivery-error'
import type { Request } from './protocol'
const native = vi.hoisted(() => ({
  save: '',
  calls: [] as string[],
  log: [] as Record<string, unknown>[],
  prompt: vi.fn(),
  pick: vi.fn(),
  inputLog: vi.fn(),
  before: vi.fn<(_value?: string) => Promise<void>>(),
  manage: vi.fn(),
  boot: vi.fn(async () => false),
  catalog: vi.fn(),
  update: vi.fn(),
  tool: vi.fn(),
  titles: vi.fn(),
  admin: vi.fn(),
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (_command: string, args?: { save: string }) => {
    if (_command === 'admin_answer') return native.admin(new TextDecoder().decode(args as unknown as Uint8Array))
    if (_command === 'diagnostics_remote_input_log') return native.inputLog(args)
    if (_command === 'remote_boot_manage') return native.manage(args)
    if (_command === 'remote_boot_pulse') return native.boot()
    if (_command === 'remote_catalog') return native.catalog(args)
    if (_command === 'remote_thread_update') return native.update(args)
    if (_command === 'remote_tool_detail') return native.tool(args)
    if (_command === 'remote_session_titles') return native.titles(args)
    if (_command === 'diagnostics_remote_log') {
      native.log.push(JSON.parse((args as unknown as { line: string }).line))
      return
    }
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
  noticeFor: vi.fn(),
  clearPeerCatalogs: vi.fn(),
  execute: async (q: Request, active: () => boolean, _cursor?: unknown, _watched?: Request, paired?: () => boolean) => {
    if (q.op === 'account.switch') native.pick(active, paired)
    native.calls.push(q.op)
    if (/^(?:prompt|slash|menu|draft|agent)\.(?!status)/.test(q.op)) native.prompt()
    if (q.op === 'workspace.list')
      return { id: q.id, workspaces: [{ id: 'w', panes: [{ id: 'p', generation: 'new' }] }] }
    if (q.op === 'pane.read') return { id: q.id, output: 'live' }
    return { id: q.id }
  },
}))
import { clearPeerCatalogs, noticeFor } from './api'
import {
  startRemote, deferPhoneAccess, login, copyLogin, enable, disable, revoke, useRemote, pair, pairQr, setupQr,
  confirmPhone, disconnect, notifyPhone, resume, settlePhone,
} from './desktop'
import * as setup from './setup'
import { resyncBoot } from './boot-snapshot'
vi.mock('./boot-snapshot', async original => ({ ...await original<typeof import('./boot-snapshot')>(), resyncBoot: vi.fn() }))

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
async function hello(ws: FakeSocket, secret: string, replacement: string) {
  ws.message('joined')
  const nonce = random()
  const phone = await channel(await importSecret(secret), ws.frames.at(-1)!, nonce, false)
  ws.message('data', nonce)
  ws.message('data', await phone.seal({ id: 'hello', replacement }))
  return phone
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
    const secret = pairQr().split('.').at(-1)!
    expect(secret).toHaveLength(64)
    const replacement = random()
    const link = await hello(ws, secret, replacement)
    await vi.waitFor(() => expect(useRemote.getState().pending).toBe(true))
    expect(useRemote.getState().connected).toBe(false)
    expect(native.calls).toEqual([])
    expect(useRemote.getState().verification).toBe(replacement.slice(0, 8))
    confirmPhone(useRemote.getState().verification)
    await vi.waitFor(() => expect(ws.frames.length).toBe(3))
    expect(await link.open(ws.frames[2])).toEqual({ id: 'paired' })
    expect(JSON.parse(native.save).secret).toBe(replacement)
    expect(JSON.parse(native.save).tasks).toEqual({ titles:true, origins:true, logs:true, commands:true, schedule:true, stop:true })
    vi.mocked(clearPeerCatalogs).mockClear()
    ws.message('left')
    expect(clearPeerCatalogs).toHaveBeenCalledOnce()
    const next = await hello(ws, replacement, replacement)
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
    const secret = pairQr().split('.').at(-1)!
    vi.advanceTimersByTime(119000)
    ws.message('joined')
    const nonce = random()
    const link = await channel(await importSecret(secret), ws.frames.at(-1)!, nonce, false)
    ws.message('data', nonce)
    const hello = await link.seal({ id: 'hello', replacement: random() })
    vi.advanceTimersByTime(1000)
    expect(ws.readyState).toBe(3)
    pair()
    const qr = pairQr()
    expect(!!qr && !qr.includes(secret)).toBe(true)
    ws.message('data', hello)
    confirmPhone(useRemote.getState().verification)
    expect(useRemote.getState()).toMatchObject({ pending: false, paired: false })
    expect(qr === pairQr()).toBe(true)
  } finally {
    await disable()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

test('peer resets retain saved chat identities only during retries of an existing pairing', async () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    native.save = JSON.stringify({ id: random(), token: random(), secret: random() })
    await startRemote()
    const ws = FakeSocket.latest
    ws.message('online')
    vi.mocked(clearPeerCatalogs).mockClear()
    ws.message('left')
    ws.message('joined')
    expect(clearPeerCatalogs).toHaveBeenCalledTimes(2)
    expect(clearPeerCatalogs).toHaveBeenNthCalledWith(1, { keepSavedChats: true })
    expect(clearPeerCatalogs).toHaveBeenNthCalledWith(2, { keepSavedChats: true })
    await revoke()
    expect(clearPeerCatalogs).toHaveBeenLastCalledWith({ keepSavedChats: false })
    FakeSocket.latest.message('joined')
    expect(clearPeerCatalogs).toHaveBeenLastCalledWith({ keepSavedChats: false })
  } finally {
    await disable()
    vi.unstubAllGlobals()
  }
})

test.each(['pause', 'revoke', 'disable', 'refusal'])('fixed pick authority survives peer reconnect and ends on %s', async end => {
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    native.pick.mockClear()
    const secret = random()
    native.save = JSON.stringify({ id: random(), token: random(), secret })
    await startRemote()
    const ws = FakeSocket.latest
    ws.message('online')
    const link = await hello(ws, secret, secret)
    await vi.waitFor(() => expect(ws.frames.length).toBe(2))
    ws.message('data', await link.seal({ id: random(), op: 'account.switch' }))
    await vi.waitFor(() => expect(ws.frames.length).toBe(3))
    const [active, paired] = native.pick.mock.calls[0]
    expect(active()).toBe(true)
    expect(paired()).toBe(true)
    ws.message('left')
    expect(active()).toBe(false)
    expect(paired()).toBe(true)
    await hello(ws, secret, secret)
    await vi.waitFor(() => expect(useRemote.getState().connected).toBe(true))
    expect(active()).toBe(false)
    expect(paired()).toBe(true)
    if (end === 'pause') { disconnect(); resume() }
    if (end === 'disable') await disable()
    if (end === 'revoke') await revoke()
    if (end === 'refusal') ws.message('revoked')
    expect(paired()).toBe(false)
  } finally {
    await disable()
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
    expect(clearPeerCatalogs).toHaveBeenLastCalledWith({ keepSavedChats: false })
    vi.advanceTimersByTime(90000)
    expect(ws.readyState).toBe(3)
    expect(FakeSocket.latest).toBe(ws)
    expect(useRemote.getState()).toMatchObject({ paused: true, paired: true, connected: false })
    resume()
    const next = FakeSocket.latest
    expect(next).not.toBe(ws)
    next.message('online')
    next.close()
    expect(clearPeerCatalogs).toHaveBeenLastCalledWith({ keepSavedChats: true })
    vi.advanceTimersByTime(2000)
    expect(FakeSocket.latest).not.toBe(next)
    expect(useRemote.getState().paused).toBe(false)
  } finally {
    await disable()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

test.each(['prompt.send', 'slash.send', 'menu.key', 'draft.send', 'draft.clear', 'agent.interrupt', 'agent.answer'] as const)('desktop sends only fixed %s failure reasons and never parks an error', async op => {
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    const secret = random()
    native.save = JSON.stringify({ id: random(), token: random(), secret })
    await startRemote()
    const ws = FakeSocket.latest
    ws.message('online')
    const link = await hello(ws, secret, secret)
    await vi.waitFor(() => expect(ws.frames.length).toBe(2))
    expect(await link.open(ws.frames[1])).toEqual({ id: 'ready' })
    native.prompt.mockImplementationOnce(() => stopDelivery('draft'))
      .mockImplementationOnce(() => { throw Error('private command or path') })
      .mockImplementationOnce(() => stopDelivery('submitted'))
      .mockImplementationOnce(() => stopDelivery('pasted'))
      .mockImplementationOnce(() => stopDelivery('slash'))
    for (const id of ['draft', 'other', 'uncertain', 'partial', 'invalid'])
      ws.message('data', await link.seal({ id, op, paneId: 'none', text: 'private words\nhere' }))
    await vi.waitFor(() => expect(ws.frames.length).toBe(7))
    expect(native.inputLog.mock.calls.map(([args]) => JSON.parse(args.line))).toEqual(
      ['draft', 'gone', 'submitted', 'pasted', 'slash'].map(reason => ({
        op, reason, check: reason === 'gone' ? 'error' : null, length: 18, lines: 2,
      })))
    expect(await link.open(ws.frames[2])).toEqual({ id: 'draft', delivery: 'unsent', error: expect.stringContaining('unsent text') })
    expect(await link.open(ws.frames[3])).toEqual({
      id: 'other', delivery: 'unknown', error: 'Delivery uncertain. Check the conversation before retrying.',
    })
    expect(await link.open(ws.frames[4])).toEqual({ id: 'uncertain', delivery: 'unknown', error: expect.stringContaining('Delivery uncertain') })
    expect(await link.open(ws.frames[5])).toEqual({ id: 'partial', delivery: 'left', error: expect.stringContaining('Enter was not sent') })
    expect(await link.open(ws.frames[6])).toEqual({ id: 'invalid', delivery: 'unsent', error: expect.stringContaining('valid command') })
  } finally {
    native.prompt.mockReset()
    native.inputLog.mockReset()
    native.calls = []
    await disable()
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
    ws.message('data', await link.seal({ ...watch, id: 'invalid', account: 'handle' }))
    ws.message('data', await link.seal({ ...watch, id: 'older', before: 'a'.repeat(64) }))
    ws.message('data', await link.seal({ ...watch, id: 'recent', recentId: 'handle' }))
    await vi.waitFor(() => expect(ws.frames.length).toBe(5))
    expect(native.calls).toEqual([])
    ws.message('data', await link.seal({ ...watch, id: 'old', generation: 'old' }))
    await vi.waitFor(() => expect(ws.frames.length).toBeGreaterThanOrEqual(7))
    ws.message('data', await link.seal({ ...watch, id: 'new', generation: 'new' }))
    await vi.waitFor(() => expect(ws.frames.length).toBeGreaterThanOrEqual(10))
    const events = []
    for (const frame of ws.frames.slice(1)) events.push(await link.open(frame))
    for (const id of ['invalid', 'older', 'recent'])
      expect(events).toContainEqual({ id, error: expect.any(String) })
    expect(events).toContainEqual(expect.objectContaining({ event: 'workspace.changed', desktopVersion, splitResumeAvailable: true, noticesRevision: expect.any(Number) }))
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
  const key = pairQr().split('.').at(-1)!
  await hello(ws, key, random())
  await vi.waitFor(() => expect(useRemote.getState().pending).toBe(true))
  native.before.mockClear()
  return ws
}

// The sessions for the next start are bound to the stored pairing.
test.each([['stored', 1], ['failed', 0]] as const)('a %s pairing rewrites the startup sessions %i times', async (outcome, times) => {
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    await pendingApproval()
    vi.mocked(resyncBoot).mockClear()
    const release = holdNextOperation()
    if (outcome === 'failed') native.before.mockReset().mockRejectedValueOnce(Error('disk'))
    confirmPhone(useRemote.getState().verification)
    await vi.waitFor(() => expect(native.before).toHaveBeenCalled())
    // Never before the new pairing is on disk.
    expect(resyncBoot).not.toHaveBeenCalled()
    release()
    if (times) await vi.waitFor(() => expect(resyncBoot).toHaveBeenCalledTimes(times))
    else await vi.waitFor(() => expect(native.save).toBe(''))
    expect(resyncBoot).toHaveBeenCalledTimes(times)
    vi.mocked(resyncBoot).mockClear()
    await disable()
    expect(native.save).toBe('')
    expect(resyncBoot).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})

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
      expect(useRemote.getState()).toMatchObject({
        enabled: false, paired: false,
        status: scenario === 'blocked' ? 'Credentials unavailable · retrying' : 'Unavailable or blocked by administrator',
      })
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
      const code = useRemote.getState().verification
      confirmPhone(code)
      confirmPhone(code)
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

test('a refused pairing is kept where it may be the only way to this PC', async () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.useFakeTimers()
  try {
    const pairing = JSON.stringify({ id: random(), token: random(), secret: random() })
    native.save = pairing
    native.boot.mockResolvedValue(true)
    await startRemote()
    const first = FakeSocket.latest
    first.message('revoked')
    await vi.advanceTimersByTimeAsync(0)
    expect(first.readyState).toBe(3)
    expect(useRemote.getState()).toMatchObject({ enabled: true, paired: true, connected: false })
    expect(useRemote.getState().status).toContain('trying again')
    await vi.advanceTimersByTimeAsync(14 * 60000)
    expect(FakeSocket.latest).toBe(first)
    await vi.advanceTimersByTimeAsync(60000)
    const second = FakeSocket.latest
    expect(second).not.toBe(first)
    second.message('online')
    expect(useRemote.getState().status).toBe('Online')
    expect(native.save).toBe(pairing)
    native.boot.mockRejectedValueOnce(Error('unknown'))
    second.message('revoked')
    await vi.advanceTimersByTimeAsync(0)
    expect(native.save).toBe('')
    expect(useRemote.getState()).toMatchObject({ enabled: false, status: 'Off' })
  } finally {
    native.boot.mockResolvedValue(false)
    vi.useRealTimers()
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
      confirmPhone(useRemote.getState().verification)
      await vi.waitFor(() => expect(native.before).toHaveBeenCalledTimes(1))
      expect(useRemote.getState()).toMatchObject({ paired: false, savingPair: true })
      pair()
      expect(!!pairQr()).toBe(false)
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
    expect(!!pairQr()).toBe(true)
  } finally {
    await disable()
    vi.unstubAllGlobals()
  }
})

test('network loss cancels a pending confirmation', async () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    const ws = await pendingApproval()
    const code = useRemote.getState().verification
    ws.close()
    confirmPhone(code)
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
    confirmPhone(useRemote.getState().verification)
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
      enabled: false, paired: false, removalFailed: true, status: expect.stringContaining('Credentials may remain on disk'),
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
  const before = 'a'.repeat(64)
  const preview = { found: true, truncated: false, older: 'b'.repeat(64),
    messages: [{ role: 'user', text: 'Hello', key: 'c'.repeat(64) }] }
  const listing = { sessions: [row], omitted: [], partial: false }
  native.catalog.mockResolvedValueOnce(listing).mockResolvedValueOnce(preview)
  expect(await remoteRecentSessions(folder, agentId, accountId)).toEqual(listing)
  expect(native.catalog).toHaveBeenLastCalledWith({ folder, agentId, accountId })
  expect(await remoteRecentThread(folder, agentId, sessionId, accountId, before)).toEqual(preview)
  expect(native.catalog).toHaveBeenLastCalledWith({ folder, agentId, sessionId, accountId, before })
  native.update.mockResolvedValueOnce(['version', preview]).mockResolvedValueOnce(['version', null])
  expect(await remoteThreadUpdate(agentId, sessionId, accountId, undefined, before)).toEqual(['version', preview])
  expect(native.update).toHaveBeenLastCalledWith({ agentId, sessionId, accountId, before })
  expect(await remoteThreadUpdate(agentId, sessionId, accountId, 'version')).toEqual(['version', null])
  expect(native.update).toHaveBeenLastCalledWith({ agentId, sessionId, accountId, previous: 'version' })
  const detail = 'd'.repeat(64)
  const tool = { state: 'pending', input: [], result: [] }
  native.tool.mockResolvedValueOnce(tool)
  expect(await remoteToolDetail(agentId, sessionId, accountId, detail)).toEqual(tool)
  expect(native.tool).toHaveBeenLastCalledWith({ agentId, sessionId, accountId, detail })
  native.catalog.mockResolvedValueOnce(tool)
  expect(await remoteRecentToolDetail(folder, agentId, sessionId, accountId, detail)).toEqual(tool)
  expect(native.catalog).toHaveBeenLastCalledWith({ folder, agentId, sessionId, accountId, detail })
  const targets = [
    { agentId, accountId, sessionId, cwd: folder },
    { agentId: 'claude-code', sessionId, cwd: 'other' },
  ]
  native.titles.mockResolvedValueOnce(['Renamed', null])
  expect(await remoteSessionTitles(targets)).toEqual(['Renamed', null])
  expect(native.titles).toHaveBeenCalledWith({ targets })
})

describe('desktop sign-in link', () => {
  beforeEach(async () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeSocket)
    native.calls = []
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
    const qr = setupQr()
    expect(qr.startsWith('https://swarmterm.rudelbruder.de/#setup=')).toBe(true)
    const [identifier, secret] = qr.split('=')[1].split('.')
    expect(/^[a-f0-9]{64}$/.test(secret) && identifier !== secret).toBe(true)
    ws.onopen()
    const { enroll } = JSON.parse(ws.frames[0])
    expect(identifier === enroll && !ws.frames[0].includes(secret)).toBe(true)
    expect(enroll.slice(0, 8) === useRemote.getState().code).toBe(true)
    await copyLogin()
    expect(openUrl).not.toHaveBeenCalled()
    expect(useRemote.getState().signInNotice).toBe('Sign-in link copied.')
    await login()
    const copied = vi.mocked(writeClipboard).mock.calls[0][0]
    expect(copied === 'https://swarmterm.rudelbruder.de/#enroll=' + enroll).toBe(true)
    expect(vi.mocked(openUrl).mock.calls[0][0] === copied).toBe(true)
    const ui = JSON.stringify(useRemote.getState())
    expect(ui.includes(enroll) || ui.includes(secret)).toBe(false)
    ws.message('online')
    expect(Boolean(setupQr() || pairQr())).toBe(false)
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
    const secret = setupQr().split('.').at(-1)!
    first.onopen()
    const { id, token } = JSON.parse(first.frames[0])
    vi.advanceTimersByTime(179000)
    first.message('pending')
    first.close()
    vi.advanceTimersByTime(1000)
    const check = FakeSocket.latest
    check.onopen()
    expect(check.frames[0] === JSON.stringify({ id, token, paired: false })).toBe(true)
    expect(useRemote.getState()).toMatchObject({ code: '', checkingRegistration: true })
    expect(!!setupQr()).toBe(false)
    pair()
    expect(!!pairQr()).toBe(false)
    await copyLogin()
    await login()
    expect(writeClipboard).not.toHaveBeenCalled()
    expect(openUrl).not.toHaveBeenCalled()
    check.message('online')
    await vi.advanceTimersByTimeAsync(15000)
    expect(FakeSocket.latest === check).toBe(true)
    expect(useRemote.getState()).toMatchObject({ status: 'Online', checkingRegistration: false, signInNotice: '' })
    expect(JSON.parse(native.save).token === token).toBe(true)
    await hello(check, secret, random())
    await vi.waitFor(() => expect(useRemote.getState().pending).toBe(true))
  })

  test('a delayed socket open cannot send an expired enrollment, and the final check times out', async () => {
    const delayed = FakeSocket.latest
    vi.setSystemTime(Date.now() + 180000)
    delayed.onopen()
    expect(delayed.frames).toHaveLength(0)
    const check = FakeSocket.latest
    check.onopen()
    expect('enroll' in JSON.parse(check.frames[0])).toBe(false)
    await vi.advanceTimersByTimeAsync(10000)
    expect(check.readyState).toBe(3)
    expect(useRemote.getState()).toMatchObject({ enabled: false, status: 'Off', checkingRegistration: false })
  })

  test('the gateway can immediately reject an unregistered device after expiry', async () => {
    vi.advanceTimersByTime(180000)
    FakeSocket.latest.message('revoked')
    await vi.advanceTimersByTimeAsync(0)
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

  async function setupHandshake() {
    const ws = FakeSocket.latest
    const secret = setupQr().split('.').at(-1)!
    const replacement = random()
    ws.message('online')
    const phone = await hello(ws, secret, replacement)
    await vi.waitFor(() => expect(useRemote.getState().pending).toBe(true))
    return { ws, secret, replacement, phone, number: useRemote.getState().verification }
  }

  test('one scan requires a matching local number before persisting only the replacement', async () => {
    const { ws, secret, replacement, phone, number } = await setupHandshake()
    expect(number).toBe(await setup.setupNumber(replacement))
    expect(number).toMatch(/^\d{5} \d{5}$/)
    expect(native.calls).toEqual([])
    const ui = JSON.stringify(useRemote.getState())
    expect([secret, replacement].some((value) => ui.includes(value) || native.save.includes(value))).toBe(false)
    pair()
    confirmPhone('different number')
    expect(useRemote.getState()).toMatchObject({ pending: true, connected: false, paired: false })
    expect(Boolean(setupQr() || pairQr())).toBe(false)
    confirmPhone(number)
    await vi.waitFor(() => expect(ws.frames.length).toBe(2))
    expect(await phone.open(ws.frames[1])).toEqual({ id: 'paired' })
    expect(JSON.parse(native.save).secret === replacement && !native.save.includes(secret)).toBe(true)
    pair()
    expect(!!pairQr()).toBe(false)
    expect(useRemote.getState()).toMatchObject({ pending: false, connected: true, paired: true })
  })

  test('a premature request cannot access inventory or survive as an approval', async () => {
    const { ws, phone, number } = await setupHandshake()
    ws.message('data', await phone.seal({ id: 'command', op: 'workspace.list' }))
    await vi.waitFor(() => expect(ws.readyState).toBe(3))
    confirmPhone(number)
    expect(native.calls).toEqual([])
    expect(useRemote.getState()).toMatchObject({ pending: false, connected: false, paired: false })
  })

  test('the original QR secret cannot become a persistent phone credential', async () => {
    const ws = FakeSocket.latest
    const key = setupQr().split('.').at(-1)!
    ws.message('online')
    await hello(ws, key, key)
    await vi.waitFor(() => expect(ws.readyState).toBe(3))
    expect(useRemote.getState()).toMatchObject({ pending: false, paired: false, pairingMode: undefined })
    expect(native.save.includes(key)).toBe(false)
  })

  test('an explicit replacement disconnects an unfinished setup handshake', () => {
    const ws = FakeSocket.latest
    ws.message('online')
    ws.message('joined')
    pair()
    expect(ws.readyState).toBe(3)
    const next = pairQr()
    ws.message('left')
    expect(!!next && pairQr() === next).toBe(true)
    expect(useRemote.getState()).toMatchObject({ pending: false, paired: false, pairingMode: 'pair' })
  })

  test.each(['reject', 'left', 'offline', 'disable', 'pause'] as const)('retires pending setup on %s', async (action) => {
    const { ws, number } = await setupHandshake()
    if (action === 'reject') await revoke()
    if (action === 'left') ws.message('left')
    if (action === 'offline') ws.close()
    if (action === 'disable') await disable()
    if (action === 'pause') disconnect()
    confirmPhone(number)
    expect(useRemote.getState()).toMatchObject({
      pending: false, paired: false, connected: false, verification: '', pairingMode: undefined,
    })
    expect(Boolean(pairQr() || setupQr())).toBe(false)
    expect(native.save && JSON.parse(native.save).secret).toBeFalsy()
  })

  test('expires an unapproved phone two minutes after registration', async () => {
    const ws = FakeSocket.latest
    const secret = setupQr().split('.').at(-1)!
    ws.message('online')
    vi.advanceTimersByTime(119000)
    await hello(ws, secret, random())
    await vi.waitFor(() => expect(useRemote.getState().pending).toBe(true))
    const { verification } = useRemote.getState()
    vi.advanceTimersByTime(1000)
    confirmPhone(verification)
    expect(ws.readyState).toBe(3)
    expect(useRemote.getState()).toMatchObject({ pending: false, paired: false, verification: '' })
  })

  test('rotating to a regular pairing QR retires the setup secret and expiry timer', () => {
    const secret = setupQr().split('.').at(-1)!
    FakeSocket.latest.message('online')
    vi.advanceTimersByTime(60000)
    pair()
    const qr = pairQr()
    expect(qr.includes('#pair=') && !qr.includes(secret)).toBe(true)
    expect(JSON.stringify(useRemote.getState()).includes(qr.split('.').at(-1)!)).toBe(false)
    vi.advanceTimersByTime(60000)
    expect(pairQr() === qr).toBe(true)
  })

  test('a delayed number calculation cannot revive an earlier phone', async () => {
    const ws = FakeSocket.latest
    const secret = setupQr().split('.').at(-1)!
    ws.message('online')
    let finish!: (value: string) => void
    const pending = new Promise<string>((resolve) => { finish = resolve })
    const calculation = vi.spyOn(setup, 'setupNumber').mockReturnValueOnce(pending)
    try {
      await hello(ws, secret, random())
      await vi.waitFor(() => expect(calculation).toHaveBeenCalledOnce())
      ws.message('left')
      pair()
      const current = pairQr()
      finish('00000 12345')
      await vi.advanceTimersByTimeAsync(0)
      confirmPhone('00000 12345')
      expect(useRemote.getState()).toMatchObject({ pending: false, paired: false, verification: '' })
      expect(!!current && pairQr() === current).toBe(true)
    } finally {
      calculation.mockRestore()
    }
  })
})

test.each([false, true])('paired phone waits for workspace adoption, premature request %s', async early => {
  vi.stubGlobal('WebSocket', FakeSocket)
  native.prompt.mockReset()
  const accept = deferPhoneAccess()
  try {
    const secret = random()
    native.save = JSON.stringify({ id: random(), token: random(), secret })
    await startRemote()
    const ws = FakeSocket.latest
    ws.message('online')
    const link = await hello(ws, secret, secret)
    const request = await link.seal({ id: 'command', op: 'prompt.send', paneId: 'original', text: 'test' })
    if (early) ws.message('data', request)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(ws.frames).toHaveLength(1)
    expect(native.prompt).not.toHaveBeenCalled()
    accept()
    if (early) {
      await vi.waitFor(() => expect(ws.readyState).toBe(3))
      expect(native.prompt).not.toHaveBeenCalled()
    } else {
      await vi.waitFor(() => expect(ws.frames.length).toBe(2))
      expect(await link.open(ws.frames[1])).toEqual({ id: 'ready' })
      ws.message('data', request)
      await vi.waitFor(() => expect(native.prompt).toHaveBeenCalledOnce())
    }
  } finally {
    accept()
    native.prompt.mockReset()
    native.calls = []
    await disable()
    vi.unstubAllGlobals()
  }
})

test('retry credential removal after a disk error', async () => {
  native.save = JSON.stringify({ id: random(), token: random() })
  native.before.mockRejectedValueOnce(Error('busy'))
  await disable()
  expect(useRemote.getState()).toMatchObject({ enabled: false, removalFailed: true })
  expect(native.save).toBeTruthy()
  const retry = disable()
  expect(useRemote.getState().removalFailed).toBe(false)
  await retry
  expect(native.save).toBe('')
  expect(useRemote.getState().status).toBe('Off')
})

test('encrypted settings requests require local review and expire with the peer', async () => {
  const { useReview } = await import('./settings-review')
  const { useBootSettings } = await import('./BootSettings')
  const off = {installed:false, enabled:false, running:false, ready:null, message:'private data'}
  native.manage.mockResolvedValue(off)
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    const secret = random()
    native.save = JSON.stringify({ id: random(), token: random(), secret })
    await startRemote()
    const ws=FakeSocket.latest
    ws.message('online')
    const link=await hello(ws,secret,secret)
    await vi.waitFor(()=>expect(ws.frames.length).toBe(2))
    await link.open(ws.frames[1])
    async function request(op:string, extra={}) {
      const index=ws.frames.length
      ws.message('data',await link.seal({id:String(index),op,...extra}))
      await vi.waitFor(()=>expect(ws.frames.length).toBe(index+1))
      return await link.open(ws.frames[index]) as import('./protocol').Response
    }
    await request('settings.get')
    const {settings}=await request('settings.get')
    expect(settings?.permissions).toEqual({ titles:true, origins:true, logs:true, commands:true, schedule:true, stop:true })
    expect(settings?.boot?.enabled).toBe(false)
    expect(JSON.stringify(settings)).not.toContain('private data')
    const payload={change:'enable',revision:settings!.revision}
    const pending=await request('settings.request',payload)
    expect(pending.settings?.pending).toBe('enable')
    expect(native.manage).toHaveBeenCalledTimes(1)
    const old=useReview.getState().review!
    await request('settings.cancel',{revision:pending.settings!.revision})
    old.decide(true)
    expect((await request('settings.request',payload)).error).toBeTruthy()
    expect(native.manage).toHaveBeenCalledTimes(1)
    native.manage.mockResolvedValue({...off,enabled:true})
    await request('settings.request',{change:'enable',revision:(await request('settings.get')).settings!.revision})
    useReview.getState().review!.decide(true)
    await vi.waitFor(()=>expect(useBootSettings.getState().status?.enabled).toBe(true))
    expect(native.manage).toHaveBeenLastCalledWith({action:'enable'})
    const status=(await request('settings.get')).settings!
    await request('settings.request',{change:'tasks',revision:status.revision,permissions:{...status.permissions,logs:false}})
    const abandoned=useReview.getState().review!
    ws.close()
    abandoned.decide(true)
    expect(JSON.parse(native.save).tasks).toBeUndefined()
  } finally {
    await disable()
    vi.unstubAllGlobals()
  }
})

test('an admin answer runs once, outside the lanes, and leaves no trace in any log', async () => {
  const { useAdmin } = await import('./admin')
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    useAdmin.setState({ admin: { locked: false, loaded: true, enabled: true, servers: [], session: null, outcome: null, request: {
      id: 'r', ticket: 't', label: 'box', target: 'someone@box', fingerprint: 'SHA256:x', reason: 'why', pane: 'p',
      idleMinutes: 120, attempts: 3, problem: null } } })
    const secret = random()
    native.save = JSON.stringify({ id: random(), token: random(), secret })
    await startRemote()
    const ws = FakeSocket.latest
    ws.message('online')
    const link = await hello(ws, secret, secret)
    await vi.waitFor(() => expect(ws.frames.length).toBe(2))
    await link.open(ws.frames[1])
    let next = 2
    async function until(check: (r: import('./protocol').Response) => boolean) {
      for (;;) {
        await vi.waitFor(() => expect(ws.frames.length).toBeGreaterThan(next), 5000)
        const r = await link.open(ws.frames[next++]) as import('./protocol').Response
        if (check(r)) return r
      }
    }
    ws.message('data', await link.seal({ id: 'w', op: 'watch' }))
    const { admin } = await until(r => !!r.admin)
    const { handle } = admin!.request!
    const password = 'made up pässword'
    const calls = native.calls.length
    ws.message('data', await link.seal({ id: 'a', op: 'admin.answer', admin: { handle, password } }))
    expect(await until(r => r.id === 'a')).toEqual({ id: 'a' })
    ws.message('data', await link.seal({ id: 'b', op: 'admin.answer', admin: { handle, password } }))
    expect((await until(r => r.id === 'b')).error).toBeTruthy()
    expect(native.admin.mock.calls).toEqual([[password]])
    expect(native.calls.slice(calls)).not.toContain('admin.answer')
    const logs = JSON.stringify([native.log, native.inputLog.mock.calls])
    expect(logs).not.toContain('pässword')
    expect(logs).not.toContain(handle)
    // A new attempt gets a new handle, which the lost connection takes along.
    const { adminView, adminReply } = await import('./admin')
    useAdmin.setState(s => ({ admin: { ...s.admin!, request: { ...s.admin!.request!, ticket: 't2' } } }))
    const unused = adminView()!.request!.handle!
    expect(unused).toBeTruthy()
    ws.close()
    const late = await adminReply({ id: 'c', op: 'admin.answer', admin: { handle: unused, password } }, () => true)
    expect(late.error).toBeTruthy()
    expect(native.admin).toHaveBeenCalledTimes(1)
  } finally {
    useAdmin.setState({ admin: undefined })
    await disable()
    vi.unstubAllGlobals()
  }
})

test('permission review expires after two minutes without granting anything', async () => {
  const { settingsReply, useReview } = await import('./settings-review')
  const { useBootSettings } = await import('./BootSettings')
  const owner = {}
  const save = vi.fn()
  vi.useFakeTimers()
  try {
    const read = () => settingsReply({ id: 'read', op: 'settings.get' }, owner, () => true, save).settings!
    const { permissions, revision } = read()
    await vi.waitFor(() => expect(useBootSettings.getState().busy).toBeNull())
    const request = { id: 'ask', op: 'settings.request', change: 'tasks', revision } as const
    expect(settingsReply({ ...request, permissions }, owner, () => true, save).error).toBeTruthy()
    settingsReply({ ...request, permissions: { ...permissions, titles: true } }, owner, () => true, save)
    const prompt = useReview.getState().review!
    expect(prompt.description).toContain('Show task titles')
    vi.advanceTimersByTime(120001)
    expect(useReview.getState().review).toBeUndefined()
    prompt.decide(true)
    expect(save).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})
test('saved task restrictions survive reconnect and malformed permissions fail closed', async () => {
  const { pairedTaskAccess } = await import('./task-access')
  const restricted = { titles:true, origins:false, logs:false, commands:false, schedule:true, stop:false }
  expect(pairedTaskAccess(null)).toBeUndefined()
  expect(pairedTaskAccess({ logs:true })).toBeUndefined()
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    native.save = JSON.stringify({ id: random(), token: random(), secret: random(), tasks: restricted })
    await startRemote()
    expect(useRemote.getState().taskAccess).toEqual(restricted)
  } finally {
    await disable()
    vi.unstubAllGlobals()
  }
})

test('an outstanding wait is repeated once per new connection until settled', async () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    native.save = JSON.stringify({ id: random(), token: random(), secret: random() })
    await startRemote()
    const online = () => {
      const ws = FakeSocket.latest
      ws.onopen()
      const data = '{"kind":"online","beats":true,"push":true}'
      ws.onmessage({ data })
      ws.onmessage({ data })
      return ws.frames.map(s => JSON.parse(s)).filter(m => m.kind === 'notify' && m.type === 'waiting')
    }
    expect(notifyPhone('waiting')).toBe(false)
    const sent = online()
    expect(sent).toEqual([{ kind: 'notify', type: 'waiting', wait: expect.stringMatching(/^[a-f0-9]{64}$/) }])
    disconnect()
    resume()
    expect(online()).toEqual(sent)
    disconnect()
    settlePhone('waiting')
    resume()
    expect(online()).toEqual([])
  } finally {
    settlePhone('waiting')
    await disable()
    vi.unstubAllGlobals()
  }
})

test('account events require the gateway capability and explicit opt-in, without profile IDs on the wire', async () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    native.save = JSON.stringify({ id: random(), token: random(), secret: random() })
    await startRemote()
    const ws = FakeSocket.latest
    ws.onopen()
    ws.onmessage({ data: '{"kind":"online","beats":true,"push":true,"alerts":1}' })
    const detail = {event:'fiveWarn', from:80, to:91, account:random()}
    expect(notifyPhone('account', 'local-only', detail, '')).toBe(false)
    expect(ws.frames).toHaveLength(1)
    ws.onmessage({ data: '{"kind":"accountAlerts","enabled":true}' })
    expect(notifyPhone('account', 'local-only', detail, '')).toBe(true)
    const alert = JSON.parse(ws.frames.at(-1)!)
    expect(alert).toEqual({kind:'notify',type:'account',wait:expect.stringMatching(/^[a-f0-9]{64}$/), ...detail})
    settlePhone('account', 'local-only')
    expect(JSON.parse(ws.frames.at(-1)!)).toEqual({...alert,kind:'settled'})
    ws.onmessage({ data: '{"kind":"accountAlerts","enabled":false}' })
    expect(notifyPhone('account', 'local-only', detail, '')).toBe(false)
  } finally {
    await disable()
    vi.unstubAllGlobals()
  }
})

test('notifyPhone sends opaque references only to a gateway that offers push for a paired phone', async () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    expect(notifyPhone('admin')).toBe(false)
    const device = { id: random(), token: random() }
    native.save = JSON.stringify({ ...device, secret: random() })
    await startRemote()
    let ws = FakeSocket.latest
    ws.onopen()
    expect(JSON.parse(ws.frames[0])).toEqual({ ...device, paired: true })
    expect(notifyPhone('admin')).toBe(false)
    ws.message('online')
    expect(notifyPhone('admin')).toBe(false)
    expect(ws.frames).toHaveLength(1)
    ws.onmessage({ data: '{"kind":"online","beats":true,"push":true}' })
    expect(notifyPhone('admin')).toBe(true)
    expect(notifyPhone('waiting')).toBe(true)
    settlePhone('admin')
    const adminWait = JSON.parse(ws.frames[1]).wait
    expect(adminWait).toMatch(/^[a-f0-9]{64}$/)
    expect(ws.frames.slice(1).map(s => JSON.parse(s))).toEqual([
      { kind: 'notify', type: 'admin', wait: adminWait },
      { kind: 'notify', type: 'waiting', wait: expect.stringMatching(/^[a-f0-9]{64}$/) },
      { kind: 'settled', type: 'admin', wait: adminWait },
    ])
    const notice = random()
    vi.mocked(noticeFor).mockReturnValueOnce(notice)
    notifyPhone('waiting', 'private-terminal-id')
    settlePhone('waiting', 'private-terminal-id')
    const wait = JSON.parse(ws.frames.at(-1)!).wait
    expect(wait).toMatch(/^[a-f0-9]{64}$/)
    expect(wait).not.toBe(notice)
    expect(ws.frames.slice(-2).map(s => JSON.parse(s))).toEqual([
      { kind: 'notify', type: 'waiting', notice, wait }, { kind: 'settled', type: 'waiting', notice, wait },
    ])
    // The gateway drops the old phone's subscriptions on this flag.
    await revoke()
    ws = FakeSocket.latest
    ws.onopen()
    expect(JSON.parse(ws.frames[0])).toEqual({ ...device, paired: false })
    ws.onmessage({ data: '{"kind":"online","beats":true,"push":true}' })
    expect(notifyPhone('waiting')).toBe(false)
    settlePhone('waiting')
    expect(ws.frames).toHaveLength(1)
    await disable()
    expect(notifyPhone('admin')).toBe(false)
  } finally {
    vi.unstubAllGlobals()
  }
})

test('an authenticated check confirms only known finished waits for this PC and kind', async () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  try {
    const pc = random(), secret = random()
    native.save = JSON.stringify({ id: pc, token: random(), secret })
    await startRemote()
    const ws = FakeSocket.latest
    ws.onopen()
    ws.onmessage({ data: '{"kind":"online","beats":true,"push":true}' })
    const notice = random()
    function ask() {
      vi.mocked(noticeFor).mockReturnValueOnce(notice)
      notifyPhone('waiting', 'same terminal')
      return JSON.parse(ws.frames.at(-1)!).wait as string
    }
    const first = ask()
    settlePhone('waiting', 'same terminal')
    const next = ask()
    expect(next).not.toEqual(first)
    notifyPhone('admin')
    const admin = JSON.parse(ws.frames.at(-1)!).wait
    notifyPhone('admin')
    expect(JSON.parse(ws.frames.at(-1)!).wait).toBe(admin)
    settlePhone('admin')
    const before = ws.frames.length
    const phone = await hello(ws, secret, secret)
    await vi.waitFor(() => expect(useRemote.getState().connected).toBe(true))
    await vi.waitFor(() => expect(ws.frames).toHaveLength(before + 2))
    expect(await phone.open(ws.frames.at(-1)!)).toEqual({ id: 'ready' })
    async function check(fields: object) {
      const id = random(), count = ws.frames.length
      ws.message('data', await phone.seal({ id, op: 'notices.check', ...fields }))
      await vi.waitFor(() => expect(ws.frames.length).toBe(count + 1))
      return phone.open(ws.frames[count])
    }
    const checks = { pc, kind: 'waiting', waits: [first, next, random(), admin] }
    expect(await check({ checks })).toMatchObject({ settled: { pc, kind: 'waiting', waits: [first] } })
    expect(await check({ checks: { ...checks, kind: 'admin' } })).toMatchObject({ settled: { pc, kind: 'admin', waits: [admin] } })
    for (const fields of [
      { checks: { ...checks, pc: random() } }, { checks: { ...checks, kind: 'other' } },
      { checks: { ...checks, waits: [first, 'bad'] } }, { checks: { ...checks, waits: Array.from({ length: 65 }, random) } },
      { checks, paneId: 'private' }, { checks: { ...checks, extra: true } }, { op: 'prompt.send', checks },
    ]) expect(await check(fields)).toEqual({ id: expect.any(String), error: expect.any(String) })
    expect(JSON.stringify(native.log)).not.toContain(first)
  } finally {
    await disable()
    vi.unstubAllGlobals()
  }
})
