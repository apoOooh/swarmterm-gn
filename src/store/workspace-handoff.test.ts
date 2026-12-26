import { afterEach, expect, it, vi } from 'vitest'
import { takeoverFailure } from '@/remote/boot-failure'
import { prepareWorkspaceHandoff } from './saved-workspaces-store'

const pane = { terminalId: 'p', spawnId: 'spawn', pid: 1, cwd: '/p',
  meta: { agentId: 'codex', sessionId: '12345678-0000-4000-8000-123456789abc', accountId: null } }
const workspace = (id: string) => ({ id, name: id, cwd: '/p', worktreeMode: false, updatedAt: 1, autoOpen: 0,
  layout: { type: 'leaf', agentId: 'codex', shellId: 'default', cwd: '/p', terminalId: 'p',
    sessionId: '12345678-0000-4000-8000-123456789abc' } })
const saved = (...ids: string[]) => JSON.stringify({ version: 1, workspaces: ids.map(workspace) })

afterEach(() => { vi.unstubAllGlobals() })

it.each([
  { failure: 'list', panes: new Error('C:\\private'), stored: saved('w') },
  { failure: 'storage', panes: [pane], stored: '{"version":2,"workspaces":[]}' },
  { failure: 'missing', panes: [], stored: saved('w') },
  { failure: 'generation', panes: [{ ...pane, spawnId: 'newer' }], stored: saved('w') },
  { failure: 'generation', panes: [pane, pane], stored: saved('w') },
  { failure: 'workspace', panes: [pane], stored: saved() },
  { failure: 'workspace', panes: [pane], stored: saved('w', 'twice') },
  { failure: 'owner', panes: [{ ...pane, cwd: '/other' }], stored: saved('w') },
])('refuses with "$failure" and without details, before any write', async ({ failure, panes, stored }) => {
  const invoke = vi.fn(async () => { if (panes instanceof Error) throw panes; return panes })
  const setItem = vi.fn()
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke }, localStorage: { getItem: () => stored, setItem } })
  const error = await prepareWorkspaceHandoff([['p', 'spawn']]).catch(e => e)
  expect(takeoverFailure(error)).toBe(failure)
  expect(String(error)).not.toContain('private')
  expect(invoke).toHaveBeenCalledOnce()
  expect(setItem).not.toHaveBeenCalled()
})
