import { afterEach, beforeEach, expect, test } from 'vitest'
import { useAccountPoolStore } from '@/store/account-pool-store'
import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { useAgentAvailabilityStore } from '@/store/agent-availability-store'
import { clearLaunch, launchOptions, resolveLaunch } from './launch'

const profile = {
  id: 'private-id', agentId: 'codex' as const, name: 'Work', configDir: 'C:/private/path',
}
const accounts = useAgentAccountsStore
const availability = useAgentAvailabilityStore
beforeEach(() => {
  // Deleting a profile triggers a pool refresh in the desktop store.
  useAccountPoolStore.setState({ refresh: async () => {} })
})
afterEach(() => {
  clearLaunch()
  accounts.setState(accounts.getInitialState())
  availability.setState(availability.getInitialState())
  useAccountPoolStore.setState(useAccountPoolStore.getInitialState())
})

test('only paired display choices are published, with a distinct real default per available agent', () => {
  accounts.setState({
    accounts: [profile, { ...profile, id: 'other-id', agentId: 'claude-code', name: 'Second' }],
    defaultNames: { codex: 'Personal' },
    statuses: { codex: { state: 'connected', email: 'private@example.test', plan: 'private-plan' } },
  })
  const options = launchOptions()
  expect(options).toEqual(launchOptions())
  expect(options.map(row => [row.agent, row.accounts.map(a => a.name)])).toEqual([
    ['codex', ['Default · Personal', 'Work']], ['claude-code', ['Default', 'Second']],
  ])
  expect(JSON.stringify(options)).not.toMatch(/private|other-id|configDir|email|plan|path/)
  const handles = options.flatMap(row => row.accounts.map(a => a.id))
  expect(new Set(handles).size).toBe(4)
  expect(resolveLaunch('codex')).toEqual({ agentId: 'codex' })
  expect(resolveLaunch('codex', handles[0])).toEqual({ agentId: 'codex', profile: {} })
  expect(resolveLaunch('codex', handles[1])).toEqual({ agentId: 'codex', profile: { accountId: profile.id } })
  for (const id of ['', 'private-id', 'Default', '0'.repeat(64), handles[2], handles[3]])
    expect(() => resolveLaunch('codex', id)).toThrow()
  availability.setState({ availability: { codex: false } })
  expect(launchOptions().map(row => row.agent)).toEqual(['claude-code'])
  expect(() => resolveLaunch('codex', handles[0])).toThrow()
  expect(() => resolveLaunch('codex')).toThrow()
  availability.setState({ availability: { codex: false, 'claude-code': false } })
  expect(launchOptions()).toEqual([])
})

test('a disconnect or intervening profile change invalidates old handles even between inventory polls', () => {
  const initial = [profile]
  accounts.setState({ accounts: initial })
  const handle = () => launchOptions()[0].accounts[1].id
  for (const replacement of [[], [{ ...profile, name: 'Renamed' }], [{ ...profile, configDir: 'C:/changed' }]]) {
    const old = handle()
    accounts.setState({ accounts: replacement })
    accounts.setState({ accounts: initial })
    expect(() => resolveLaunch('codex', old)).toThrow()
    expect(handle()).not.toBe(old)
  }
  const old = handle()
  accounts.setState({ statuses: { codex: { state: 'expired' } } })
  expect(handle()).toBe(old)
  clearLaunch()
  expect(() => resolveLaunch('codex', old)).toThrow()
  expect(handle()).not.toBe(old)
  accounts.setState({ error: 'private path' })
  expect(launchOptions().flatMap(row => row.accounts.map(a => a.name))).not.toContain('Work')
})

test('long, ambiguous or sensitive labels get safe distinct names in a bounded list', () => {
  const labels = [
    'Work', 'Work', 'Default', 'C:\\private', 'private@example.test', 'private-id', 'hidden\u202e',
    '\x1b[2J', 'x'.repeat(120), 'sk-live-1234567890123456789', '+49 1234 567890', 'Bearer secret', 'sk-live-example',
  ]
  accounts.setState({
    defaultNames: { codex: 'private@example.test' },
    accounts: Array.from({ length: 128 }, (_, i) => ({
      ...profile, name: labels[i] ?? 'Work', id: i === 0 ? profile.id : 'account-' + i,
    })),
  })
  const rows = launchOptions()[0].accounts
  expect(rows).toHaveLength(129)
  expect(resolveLaunch('codex', rows[128].id).profile?.accountId).toBe('account-127')
  expect(rows[0].name).toBe('Default')
  expect(new Set(rows.map(a => a.name)).size).toBe(rows.length)
  expect(rows.every(a => a.name.length <= 64)).toBe(true)
  expect(JSON.stringify(rows)).not.toMatch(/private|example|hidden|2J|xxxx|sk-live|1234 567|secret/i)
})
