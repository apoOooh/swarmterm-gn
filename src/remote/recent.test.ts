import { afterEach, expect, test, vi } from 'vitest'
import { clearRecent, executeRecent, listRecent } from './recent'
import { RECENT_SCAN_INTERVAL_MS, RECENT_TTL_MS, recentRequest } from './protocol'

const fake = vi.hoisted(() => ({
  list: vi.fn(),
  read: vi.fn(),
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
  remoteRecentSessions: fake.list,
  remoteRecentThread: fake.read,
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
  fake.list.mockResolvedValue([{ sessionId: 's', title: 'Chat', updatedAtMs: 1 }])
  fake.read.mockResolvedValue({ found: true, truncated: false, messages: [] })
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
