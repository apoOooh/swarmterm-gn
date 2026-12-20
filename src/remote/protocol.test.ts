import { expect, test } from 'vitest'
import {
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
  const before = 'a'.repeat(64)
  expect(recentListRequest('w')).toEqual({ op: 'session.list', workspaceId: 'w' })
  expect(recentRequest('thread.get', 'w', 'r', before)).toEqual({
    op: 'thread.get', workspaceId: 'w', recentId: 'r', before,
  })
  expect(recentRequest('session.resume', 'w', 'r')).toEqual({
    op: 'session.resume', workspaceId: 'w', recentId: 'r',
  })
})
