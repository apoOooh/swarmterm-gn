import { afterEach, expect, test, vi } from 'vitest'
import { clearRecent, executeRecent, listRecent } from './recent'
import { RECENT_SCAN_INTERVAL_MS, RECENT_TTL_MS, recentRequest, recentToolRequest } from './protocol'

const fake = vi.hoisted(() => ({
  list: vi.fn(),
  read: vi.fn(),
  tool: vi.fn(),
  create: vi.fn(),
  detached: vi.fn(),
}))
vi.mock('@/store/app-store', () => ({
  useAppStore: {
    subscribe: vi.fn(),
    getState: () => ({
      createWorkspace: fake.create,
      workspaces: [{
        id: 'w',
        cwd: 'local',
        layout: { type: 'leaf', agentId: 'codex', terminalId: 't' },
      }],
    }),
  },
}))
vi.mock('@/tauri/remote', () => ({
  remoteRecentSessions: async (...args: unknown[]) => {
    const rows = await fake.list(...args)
    return Array.isArray(rows) ? { sessions: rows, omitted: [], partial: false } : rows
  },
  remoteRecentThread: fake.read,
  remoteRecentToolDetail: fake.tool,
}))
vi.mock('./detached', () => ({ detachedConflicts: fake.detached }))

const active = () => true
let now = 0
async function scan() {
  const response = await listRecent('scan', 'w', active)
  return response.recent![0].id
}
async function setup() {
  now += RECENT_TTL_MS
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  fake.list.mockReset().mockResolvedValue([{ sessionId: 's', title: 'Chat', updatedAtMs: 1 }])
  fake.read.mockReset().mockResolvedValue({ found: true, truncated: false, messages: [] })
  fake.create.mockClear()
  fake.detached.mockResolvedValue(() => false)
  return scan()
}
afterEach(() => {
  clearRecent()
  vi.restoreAllMocks()
})

test('refresh at the cooldown boundary replaces the previous catalog', async () => {
  const original = await setup()
  now += RECENT_SCAN_INTERVAL_MS - 1
  await expect(scan()).rejects.toThrow()
  now++
  expect(await scan()).not.toBe(original)
  const q = { id: 'read', ...recentRequest('thread.get', 'w', original) }
  await expect(executeRecent(q, active)).rejects.toThrow()
  expect(fake.read).not.toHaveBeenCalled()
})

test('an incomplete list says so instead of looking empty', async () => {
  await setup()
  fake.detached.mockResolvedValue((id: string) => id === 'detached')
  const cases = [
    [[], undefined],
    [{ sessions: [], omitted: ['private'], partial: false }, /^1 session could not be checked/],
    [{ sessions: [], omitted: ['private', 'b', 'c'], partial: true }, /^3 sessions could not be checked.*not complete/],
    [{ sessions: [], omitted: ['detached'], partial: false }, undefined],
    [Error('private path'), /could not be read/],
  ] as const
  for (const [result, note] of cases) {
    now += RECENT_SCAN_INTERVAL_MS
    if (result instanceof Error) fake.list.mockRejectedValueOnce(result)
    else fake.list.mockResolvedValueOnce(result)
    const reply = await listRecent('scan', 'w', active)
    expect(reply.recent).toEqual([])
    if (note) expect(reply.note).toMatch(note)
    else expect(reply.note).toBeUndefined()
    expect(JSON.stringify(reply)).not.toContain('private')
  }
  for (const count of [40, 41]) {
    now += RECENT_SCAN_INTERVAL_MS
    fake.list.mockResolvedValueOnce(Array.from({ length: 41 }, (_, n) => ({ sessionId: 's' + n, title: '', updatedAtMs: n })))
    fake.detached.mockResolvedValue((id: string) => count === 40 && id === 's0')
    const reply = await listRecent('scan', 'w', active)
    expect(reply.recent).toHaveLength(40)
    expect(reply.note ?? '').toMatch(count === 40 ? /^$/ : /not complete/)
  }
})

test('a handle remains readable up to but excluding its expiration instant', async () => {
  const q = { id: 'read', ...recentRequest('thread.get', 'w', await setup()) }
  now += RECENT_TTL_MS - 1
  expect((await executeRecent(q, active)).page?.found).toBe(true)
  now++
  await expect(executeRecent(q, active)).rejects.toThrow()
  expect(fake.read).toHaveBeenCalledOnce()
})

test('revocation while awaiting the final host check prevents workspace creation', async () => {
  const q = { id: 'resume', ...recentRequest('session.resume', 'w', await setup()) }
  fake.detached.mockImplementationOnce(async () => {
    clearRecent()
    return () => false
  })
  await expect(executeRecent(q, active)).rejects.toThrow()
  expect(fake.read).toHaveBeenCalledOnce()
  expect(fake.create).not.toHaveBeenCalled()
})

const token = (n: number) => n.toString(16).padStart(64, '0')
const page = (n: number) => ({
  found: true, truncated: false, older: token(n), messages: [],
})
const read = (recentId: string, before?: string) => ({
  id: 'preview', ...recentRequest('thread.get', 'w', recentId, before),
})

async function twoSessions() {
  await setup()
  now += RECENT_SCAN_INTERVAL_MS
  fake.list.mockResolvedValue([
    { sessionId: 'one', title: 'One', updatedAtMs: 2 },
    { sessionId: 'two', title: 'Two', updatedAtMs: 1 },
  ])
  return (await listRecent('scan', 'w', active)).recent!.map(r => r.id)
}

test('a preview still opening at expiry cannot issue its first continuation', async () => {
  const id = await setup()
  fake.read.mockImplementationOnce(async () => {
    now += RECENT_TTL_MS
    return page(1)
  })
  await expect(executeRecent(read(id), active)).rejects.toThrow()
  await expect(executeRecent(read(id, token(1)), active)).rejects.toThrow()
  expect(fake.read).toHaveBeenCalledOnce()
})

test.each(['expiry', 'read limit'])('only an exact advancing preview survives %s', async (limit) => {
  const [first, second] = await twoSessions()
  let count = 0
  fake.read.mockImplementation(async () => page(++count))
  const next = read(first, token(1))
  await expect(executeRecent(next, active)).rejects.toThrow()
  expect(fake.read).not.toHaveBeenCalled()
  expect((await executeRecent(read(first), active)).page).toEqual(page(1))
  if (limit === 'expiry') now += RECENT_TTL_MS
  else for (let n = 1; n < 60; n++) await executeRecent(read(first, token(n)), active)
  const current = token(count)
  for (const q of [
    read(first), read(second), read(second, current), read(first, token(999)),
    { ...read(first), op: 'session.resume' as const },
    { ...read(first, current), op: 'session.resume' as const },
  ]) await expect(executeRecent(q, active)).rejects.toThrow()
  expect(fake.read).toHaveBeenCalledTimes(limit === 'expiry' ? 1 : 60)
  for (let n = count; n <= 65; n++) {
    const q = read(first, token(n))
    expect((await executeRecent(q, active)).page).toEqual(page(n + 1))
    expect(fake.read).toHaveBeenLastCalledWith('local', 'codex', 'one', undefined, token(n))
    await expect(executeRecent(q, active)).rejects.toThrow()
  }
  fake.read.mockResolvedValueOnce({ found: true, truncated: false, messages: [] })
  const last = read(first, token(66))
  expect((await executeRecent(last, active)).page?.older).toBeUndefined()
  await expect(executeRecent(last, active)).rejects.toThrow()
  await expect(executeRecent({ ...read(first), op: 'session.resume' }, active)).rejects.toThrow()
  expect(fake.create).not.toHaveBeenCalled()
  expect(fake.read).toHaveBeenCalledTimes(67)
})

test('the 60th ordinary read is allowed and does not renew open or resume rights', async () => {
  const q = read(await setup())
  for (let i = 0; i < 60; i++) await executeRecent(q, active)
  await expect(executeRecent(q, active)).rejects.toThrow()
  await expect(executeRecent({ ...q, op: 'session.resume' }, active)).rejects.toThrow()
  expect(fake.read).toHaveBeenCalledTimes(60)
})

test.each(['missing', 'error', 'stalled', 'malformed'])('a %s continuation cannot authorize another read', async (bad) => {
  const id = await setup()
  const q = read(id, token(1))
  fake.read.mockResolvedValueOnce(page(1))
  await executeRecent(read(id), active)
  now += RECENT_TTL_MS
  if (bad === 'error') fake.read.mockRejectedValueOnce(Error('unavailable'))
  else fake.read.mockResolvedValueOnce({
    ...page(2), found: bad !== 'missing',
    older: bad === 'malformed' ? 'bad' : bad === 'stalled' ? token(1) : token(2),
  })
  await expect(executeRecent(q, active)).rejects.toThrow()
  await expect(executeRecent(q, active)).rejects.toThrow()
  await expect(executeRecent(read(id, token(2)), active)).rejects.toThrow()
  expect(fake.read).toHaveBeenCalledTimes(2)
})

test('a continuation is single-flight and superseded responses cannot revive it or revoke a newer preview', async () => {
  const [first, second] = await twoSessions()
  fake.read.mockResolvedValueOnce(page(1))
  await executeRecent(read(first), active)
  const q = read(first, token(1))
  let finish!: (value: ReturnType<typeof page>) => void
  fake.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const pending = executeRecent(q, active)
  await expect(executeRecent(q, active)).rejects.toThrow()
  expect(fake.read).toHaveBeenCalledTimes(2)
  fake.read.mockResolvedValueOnce(page(3)).mockResolvedValueOnce(page(4))
  await executeRecent(read(second), active)
  await executeRecent(read(first), active)
  finish(page(2))
  await expect(pending).rejects.toThrow()
  await expect(executeRecent(read(first, token(2)), active)).rejects.toThrow()
  await expect(executeRecent(read(second, token(3)), active)).rejects.toThrow()
  expect((await executeRecent(read(first, token(4)), active)).page?.found).toBe(true)
  expect(fake.read).toHaveBeenCalledTimes(5)
})

test('tool rows stay readable for the open preview only and never extend its rights', async () => {
  const [first, second] = await twoSessions()
  const tool = { state: 'ok', result: [] }
  fake.tool.mockReset().mockResolvedValue(tool)
  const detail = (id: string) => ({ id: 'tool', ...recentToolRequest('w', id, token(9)) })
  await expect(executeRecent(detail(first), active)).rejects.toThrow()
  expect(fake.tool).not.toHaveBeenCalled()
  // A preview without earlier pages keeps its rows after the list expires.
  await executeRecent(read(first), active)
  now += RECENT_TTL_MS
  expect(await executeRecent(detail(first), active)).toEqual({ id: 'tool', tool })
  expect(fake.tool).toHaveBeenLastCalledWith('local', 'codex', 'one', undefined, token(9))
  for (const q of [read(first), detail(second), { ...detail(first), workspaceId: 'x' },
    { ...read(first), op: 'session.resume' as const }]) await expect(executeRecent(q, active)).rejects.toThrow()
  fake.tool.mockRejectedValueOnce(Error('private'))
  const failed = await executeRecent(detail(first), active)
  expect(failed.error).toBeTruthy()
  expect(failed.error).not.toContain('private')
  expect((await executeRecent(detail(first), active)).tool).toEqual(tool)
  let finish!: (value: typeof tool) => void
  fake.tool.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const pending = executeRecent(detail(first), active)
  await expect(executeRecent(detail(first), active)).rejects.toThrow()
  finish(tool)
  expect((await pending).tool).toEqual(tool)
  fake.tool.mockImplementationOnce(async () => { clearRecent(); return tool })
  await expect(executeRecent(detail(first), active)).rejects.toThrow()
})

test('reading a tool row does not consume the next page of its preview', async () => {
  const id = await setup()
  fake.read.mockResolvedValueOnce(page(1)).mockResolvedValueOnce(page(2))
  fake.tool.mockReset().mockResolvedValue({ state: 'ok', result: [] })
  await executeRecent(read(id), active)
  await executeRecent({ id: 'tool', ...recentToolRequest('w', id, token(9)) }, active)
  expect((await executeRecent(read(id, token(1)), active)).page).toEqual(page(2))
})
