import { expect, it } from 'vitest'
import { allocateAccounts, allocatePanes, selectionFromValue, selectionValue, splitAccountFor, splitPaneAccount, workspaceAccountSelections } from './agent-accounts'
import { accountLabel, defaultAccountLabel } from './agent-accounts'
import { sessionKey, mergeSessions } from './agent-sessions'
import type { AgentAccount } from '@/tauri/accounts'

const accounts: AgentAccount[] = [
  { id: 'claude-a', agentId: 'claude-code', name: 'A', configDir: 'C:/isolated/a' },
  { id: 'claude-b', agentId: 'claude-code', name: 'B', configDir: 'C:/isolated/b' },
  { id: 'codex-c', agentId: 'codex', name: 'C', configDir: 'C:/isolated/c' }
]
it('rotates independently per CLI including its default, never lending another CLI profile', () => {
  expect(allocateAccounts(['claude-code', 'codex', 'claude-code', 'terminal', 'codex', 'claude-code', 'claude-code'], accounts, { 'claude-code': { mode: 'round-robin' }, codex: { mode: 'round-robin' } })).toEqual([undefined, undefined, 'claude-a', undefined, 'codex-c', 'claude-b', undefined])
})
it('uses fixed profiles and falls back when a chosen profile was removed or belongs to another CLI', () => {
  expect(allocateAccounts(['claude-code', 'claude-code', 'codex'], accounts, { 'claude-code': { mode: 'fixed', accountId: 'claude-b' }, codex: { mode: 'fixed', accountId: 'claude-a' } })).toEqual(['claude-b', 'claude-b', undefined])
  expect(allocateAccounts(['codex'], [], { codex: { mode: 'fixed', accountId: 'gone' } })).toEqual([undefined])
})
it('picks a split pane account from the workspace choice, else the source pane', () => {
  const claude = (accountId?: string) => ({ agentId: 'claude-code', accountId })
  expect(splitAccountFor('claude-code', { mode: 'fixed', accountId: 'claude-b' }, accounts, [claude()], claude('claude-a'))).toBe('claude-b')
  expect(splitAccountFor('claude-code', { mode: 'round-robin' }, accounts, [claude(), { agentId: 'codex' }], claude())).toBe('claude-a')
  expect(splitAccountFor('claude-code', { mode: 'fixed', accountId: 'gone' }, accounts, [], claude('claude-a'))).toBe('claude-a')
  expect(splitAccountFor('claude-code', undefined, accounts, [], { agentId: 'codex', accountId: 'codex-c' })).toBeUndefined()
  expect(splitAccountFor('terminal', { mode: 'round-robin' }, accounts, [], claude('claude-a'))).toBeUndefined()
})
it('starts pooled Claude panes on the picked member and carries the pool id (SWA-112)', () => {
  const pick = (poolId: string) => poolId === 'p' ? { accountId: 'claude-b' } : poolId === 'd' ? {} : undefined
  expect(allocatePanes(['claude-code', 'codex', 'claude-code'], accounts, { 'claude-code': { mode: 'pool', poolId: 'p' } }, pick))
    .toEqual([{ accountId: 'claude-b', poolId: 'p' }, {}, { accountId: 'claude-b', poolId: 'p' }])
  expect(allocatePanes(['claude-code'], accounts, { 'claude-code': { mode: 'pool', poolId: 'd' } }, pick)).toEqual([{ poolId: 'd' }])
  // Unknown pool or no picker: an unpooled pane on the default profile.
  expect(allocatePanes(['claude-code'], accounts, { 'claude-code': { mode: 'pool', poolId: 'gone' } }, pick)).toEqual([{}])
  expect(allocateAccounts(['claude-code'], accounts, { 'claude-code': { mode: 'pool', poolId: 'p' } })).toEqual([undefined])
  // Pools are Claude only.
  expect(allocatePanes(['codex'], accounts, { codex: { mode: 'pool', poolId: 'p' } }, pick)).toEqual([{}])
})
it('splits into the workspace pool, or inherit the source pane\'s pool', () => {
  const pick = () => ({ accountId: 'claude-a' })
  const claude = (accountId?: string, poolId?: string) => ({ agentId: 'claude-code', accountId, poolId })
  expect(splitPaneAccount('claude-code', { mode: 'pool', poolId: 'p' }, accounts, [], claude('claude-b'), pick)).toEqual({ accountId: 'claude-a', poolId: 'p' })
  expect(splitPaneAccount('claude-code', undefined, accounts, [], claude('claude-b', 'q'), pick)).toEqual({ accountId: 'claude-b', poolId: 'q' })
  expect(splitPaneAccount('claude-code', undefined, accounts, [], claude(undefined, 'q'))).toEqual({ poolId: 'q' })
  expect(splitPaneAccount('codex', undefined, accounts, [], claude('claude-b', 'q'))).toEqual({})
  expect(splitPaneAccount('claude-code', { mode: 'pool', poolId: 'gone' }, accounts, [], claude('claude-b'), () => undefined)).toEqual({ accountId: 'claude-b' })
})
it('maps composer select values to selections and back, pools included', () => {
  for (const selection of [{ mode: 'round-robin' as const }, { mode: 'pool' as const, poolId: 'p' }, { mode: 'fixed' as const, accountId: 'claude-a' }, { mode: 'fixed' as const }]) {
    expect(selectionFromValue(selectionValue(selection))).toEqual(selection)
  }
  expect(selectionValue(undefined)).toBe('')
})
it('keeps only non-default workspace account choices', () => {
  expect(workspaceAccountSelections({ 'claude-code': { mode: 'fixed' }, codex: { mode: 'round-robin' } })).toEqual({ codex: { mode: 'round-robin' } })
  expect(workspaceAccountSelections({ 'claude-code': { mode: 'fixed' } })).toBeUndefined()
  expect(workspaceAccountSelections({ 'claude-code': { mode: 'pool', poolId: 'p' } })).toEqual({ 'claude-code': { mode: 'pool', poolId: 'p' } })
})
it('keeps identical session ids in different account stores separate', () => {
  const entry = { agentId: 'codex', sessionId: '018f3b2a-7c1d-4e0a-9b2f-1a2b3c4d5e6f', title: 'Conversation', cwd: 'C:/repo', updatedAtMs: 10 }
  const rows = [entry, { ...entry, accountId: 'codex-c' }]
  expect(sessionKey(rows[0])).not.toBe(sessionKey(rows[1]))
  expect(mergeSessions(rows, {})).toHaveLength(2)
})

it('labels the default profile with its stored name, else "Default"', () => {
  expect(defaultAccountLabel('codex', { codex: 'Personal' })).toBe('Personal')
  expect(defaultAccountLabel('claude-code', { codex: 'Personal' })).toBe('Default')
  expect(defaultAccountLabel('codex', { codex: '   ' })).toBe('Default')
  expect(defaultAccountLabel('gemini', { codex: 'Personal' })).toBe('Default')
  expect(defaultAccountLabel(undefined, {})).toBe('Default')
})

it('accountLabel uses the given default label only for the default profile', () => {
  const accounts: AgentAccount[] = [{ id: 'a', agentId: 'codex', name: 'Work', configDir: '/w' }]
  expect(accountLabel(undefined, accounts, 'Personal')).toBe('Personal')
  expect(accountLabel(undefined, accounts)).toBe('Default')
  expect(accountLabel('a', accounts, 'Personal')).toBe('Work')
  expect(accountLabel('gone', accounts, 'Personal')).toBe('Unavailable account')
})
