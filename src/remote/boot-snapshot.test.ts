import { expect, test } from 'vitest'
import type { SavedWorkspace, SavedLeaf } from '@/lib/saved-workspaces'
import { bootPanes } from './boot-snapshot'

const pane: SavedLeaf = { type: 'leaf', agentId: 'claude-code', accountId: 'profile1',
  terminalId: 'x', sessionId: '12345678-1000-4000-8000-000000000000', cwd: 'C:/demo', shellId: 'pwsh' }
const ws: SavedWorkspace = { id: 'one', name: 'Test', cwd: pane.cwd, worktreeMode: false,
  updatedAt: 0, autoOpen: 0, layout: pane }
test('only eligible pinned sessions cross the boot boundary, with stable ids', () => {
  expect(bootPanes([{ ...ws, autoOpen: undefined }, { ...ws, worktreeMode: true },
    ...[{ sessionId: undefined }, { terminalId: undefined }, { agentId: 'terminal' },
      { worktreeBranch: 'side' }].map(fields => ({ ...ws, layout: { ...pane, ...fields } }))])).toEqual([])
  const rows = bootPanes([{ ...ws, layout: { type: 'split', direction: 'vertical', sizes: [1, 1],
    children: [pane, { ...pane, terminalId: 'y', agentId: 'codex', launchMode: 'dangerous' }] } }])
  expect(rows.map(p => p.terminalId)).toEqual(['x', 'y'])
  expect(rows[0].accountId).toBe('profile1')
  expect(rows[1]).not.toHaveProperty('launchMode')
  expect(rows[1]).not.toHaveProperty('shellId')
})
