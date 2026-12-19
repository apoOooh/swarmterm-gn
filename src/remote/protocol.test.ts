import { expect, test } from 'vitest'
import {
  MAX_PAGE_MESSAGES,
  MAX_PAGE_CHARS,
  paginate,
  paneRequest,
  paneTarget,
  recentListRequest,
  recentRequest,
  validWorkspaceName,
  MAX_WORKSPACE_NAME_LENGTH,
  type Pane,
} from './protocol'

const pane: Pane = {
  id: 'p', name: 'Chat', agent: 'codex', status: 'blocked', history: true,
  generation: 'conversation', action: 'choice', question: 'Continue?',
}

test('pane commands capture both guards and omit display data', () => {
  const target = { workspaceId: 'w', paneId: 'p', generation: 'conversation', action: 'choice' }
  expect(paneTarget('w', pane)).toEqual(target)
  expect(paneRequest('w', pane, { op: 'agent.answer', text: 'Continue?' })).toEqual({
    ...target, op: 'agent.answer', text: 'Continue?',
  })
  expect(paneRequest('w', pane, { op: 'session.create', agent: 'codex', account: 'handle' })).toEqual({
    ...target, op: 'session.create', agent: 'codex', account: 'handle',
  })
  expect(JSON.stringify(paneTarget(undefined, undefined))).toBe('{}')
})

test('workspace names are optional display labels, never paths or control sequences', () => {
  for (const value of ['  Design 🎨  ', 'Review: polish', 'x'.repeat(MAX_WORKSPACE_NAME_LENGTH)])
    expect(validWorkspaceName(value)).toBe(true)
  for (const value of [null, 1, {}, '', '  ', 'x'.repeat(MAX_WORKSPACE_NAME_LENGTH + 1),
    'C:\\Users\\me', ' d:folder', '../escape', 'x\n', '\x1b[2J', 'a\u202eb', '\ud800', 'a\u2028b'])
    expect(validWorkspaceName(value)).toBe(false)
})

test('recent commands use the opaque handle without a live pane target', () => {
  expect(recentListRequest('w')).toEqual({ op: 'session.list', workspaceId: 'w' })
  expect(recentRequest('thread.get', 'w', 'r', 'cursor')).toEqual({
    op: 'thread.get', workspaceId: 'w', recentId: 'r', before: 'cursor',
  })
  expect(recentRequest('session.resume', 'w', 'r')).toEqual({
    op: 'session.resume', workspaceId: 'w', recentId: 'r',
  })
})

const message = { role: 'user' as const, text: 'again' }
const thread = { found: true, truncated: false, messages: [message] }

test('identical messages page without overlap and keep keys when new rows arrive', async () => {
  const messages = Array.from({ length: MAX_PAGE_MESSAGES + 1 }, () => message)
  const latest = await paginate({ ...thread, messages })
  expect(latest.messages).toHaveLength(MAX_PAGE_MESSAGES)
  expect(latest.older).toBe(latest.messages[0].key)
  const older = await paginate({ ...thread, messages: [...messages, message] }, latest.older)
  expect(older.messages).toHaveLength(1)
  expect(older.older).toBeUndefined()
  expect(new Set([...older.messages, ...latest.messages].map((m) => m.key)).size).toBe(messages.length)
  await expect(paginate(thread, latest.older)).rejects.toThrow()
})

test('page size includes serialized metadata and always makes progress on one large row', async () => {
  const large = { ...message, text: 'x'.repeat(MAX_PAGE_CHARS) }
  const input = { ...thread, messages: [message, large] }
  const page = await paginate(input)
  expect(page.messages.map((m) => m.text)).toEqual([large.text])
  expect((await paginate(input, page.older)).messages.map((m) => m.text)).toEqual(['again'])
})
