import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { fail } from './protocol'

// Keep the directory local. Native code independently resolves the selected
// profile and rejects ambiguous or mismatched account IDs.
export function profileDirectory(agentId: string, accountId?: string) {
  if (!accountId) return
  const { accounts, error } = useAgentAccountsStore.getState()
  if (error !== null) return
  const matches = accounts.filter(a => a.id === accountId)
  if (matches.length === 1 && matches[0].agentId === agentId) return matches[0].configDir
}

// Compare on every edit during a read. Comparing the two endpoints misses
// removal and restoration or a temporary switch to another directory.
export function observeProfile(agentId: string, accountId?: string) {
  if (accountId === undefined) return
  const directory = profileDirectory(agentId, accountId) || fail()
  let changed = false
  const unsubscribe = useAgentAccountsStore.subscribe((next, prev) => {
    if (next.accounts !== prev.accounts || next.error !== prev.error)
      changed ||= profileDirectory(agentId, accountId) !== directory
  })
  return { current: () => !changed, unsubscribe }
}
