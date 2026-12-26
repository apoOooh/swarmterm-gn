import { expect, it } from 'vitest'
import type { DetachedPane } from '@/tauri/terminal-host'
import { adoptFreshPanes } from './boot-adoption'
import { readSaved, storeSaved, type SavedWorkspace } from './saved-workspaces'

const sessionId = '12345678-0000-4000-8000-123456789abc'
const pane = (terminalId: string, workspaceId: string, more = {}): DetachedPane => ({
  terminalId, spawnId: 's', pid: 1, cwd: 'C:/home',
  meta: { agentId: 'claude-code', accountId: null, fresh: { workspaceId, workspaceName: 'Recovery', name: 'Claude Code', sessionId }, ...more },
})
const saved: SavedWorkspace = { id: 'w', name: 'Mine', cwd: 'C:/p', worktreeMode: false, updatedAt: 1, autoOpen: 3,
  layout: { type: 'leaf', agentId: 'codex', shellId: 'default', cwd: 'C:/p', terminalId: 'known' } }

it('adds a session to the workspace the phone chose, or to a new one that opens on start', () => {
  const list = adoptFreshPanes([saved], [pane('a', 'w', { accountId: 'work' }), pane('b', 'recovery'), pane('c', 'recovery')], 9)
  expect(list).toHaveLength(2)
  expect(list[0]).toMatchObject({ id: 'w', autoOpen: 3, layout: { children: [saved.layout, { terminalId: 'a', accountId: 'work', cwd: 'C:/home' }] } })
  expect(list[1]).toMatchObject({ id: 'recovery', name: 'Recovery', cwd: 'C:/home', autoOpen: 4,
    layout: { children: [{ terminalId: 'b', sessionId, launchMode: 'default', name: 'Claude Code' }, { terminalId: 'c' }] } })
  // What was written is read back unchanged.
  let raw = ''
  storeSaved({ setItem: (_, value) => { raw = value } }, list)
  expect(readSaved({ getItem: () => raw })).toEqual(expect.arrayContaining(list))
  expect(adoptFreshPanes(list, [pane('a', 'w'), pane('b', 'recovery')], 10)).toEqual(list)
})

it('ignores panes that are not fresh and drops a session id no CLI would take', () => {
  expect(adoptFreshPanes([saved], [{ ...pane('a', 'w'), meta: { agentId: 'codex' } }, { ...pane('b', 'w'), meta: null },
    pane('c', 'w', { agentId: 'terminal' })], 9)).toEqual([saved])
  const [, w] = adoptFreshPanes([saved], [pane('a', 'x', { fresh: { workspaceId: 'x', workspaceName: 'X', name: 'C', sessionId: '; rm' } })], 9)
  expect(w.layout).not.toHaveProperty('sessionId')
})
