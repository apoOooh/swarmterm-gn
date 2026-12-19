import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { useAgentAvailabilityStore } from '@/store/agent-availability-store'
import { inspectSavedWorkspace } from '@/tauri/sessions'
import { random, valid } from './channel'
import { fail, supported, type LaunchAgent } from './protocol'

const agents = ['codex', 'claude-code'] as const
const MAX_PROFILES = 32
type Choice = { agentId: LaunchAgent['agent']; accountId?: string | null }
const handles = new Map<string, Choice>()
let options: LaunchAgent[] | undefined

// Keep handles stable across inventory polls. Invalidate between polls too:
// deleting a profile and adding it back cannot resurrect a pending choice.
export function clearLaunch() {
  handles.clear()
  options = undefined
}
useAgentAccountsStore.subscribe((next, prev) => {
  if (next.accounts !== prev.accounts || next.defaultNames !== prev.defaultNames || next.error !== prev.error)
    clearLaunch()
})
useAgentAvailabilityStore.subscribe((next, prev) => {
  if (agents.some(id => (next.availability[id] === false) !== (prev.availability[id] === false)))
    clearLaunch()
})

// Only short user-assigned aliases are eligible. Never consult login status
// (email, plan, usage) or use a profile path or identifier as a fallback.
function alias(raw: string | undefined, ids: string[]): string | undefined {
  const name = raw?.normalize('NFKC').trim()
  if (!name || name.length > 48 || !/^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._()'-]*$/u.test(name)) return
  if (/\b(?:bearer|password|secret|token|key)\b|\b(?:sk-|ghp_|github_pat_)|[a-z0-9_.-]{24}|(?:\d\D*){7}/i.test(name)) return
  if (ids.some(id => name.toLowerCase().includes(id))) return
  return name
}

export function launchOptions(): LaunchAgent[] {
  if (options) return options
  const { accounts, defaultNames, error } = useAgentAccountsStore.getState()
  const { availability } = useAgentAvailabilityStore.getState()
  if (error !== null) return []
  const ids = accounts.map(a => a.id.toLowerCase())
  options = agents.filter(id => availability[id] !== false).map(agent => {
    const used = new Set<string>()
    function register(accountId: string | null, base: string) {
      let name = base
      for (let n = 2; used.has(name.toLowerCase()); n++) name = base + ' (' + n + ')'
      used.add(name.toLowerCase())
      const id = random()
      handles.set(id, { agentId: agent, accountId })
      return { id, name }
    }
    const label = alias(defaultNames[agent], ids)
    const first = register(null, label && label.toLowerCase() !== 'default' ? 'Default · ' + label : 'Default')
    used.add('default')
    const rows = accounts.filter(a => a.agentId === agent).slice(0, MAX_PROFILES)
      .map((a, i) => register(a.id, alias(a.name, ids) ?? 'Profile ' + (i + 1)))
    return { agent, accounts: [first, ...rows] }
  })
  return options
}

export function resolveLaunch(agent?: string, account?: string): Choice {
  if (!supported(agent) || useAgentAvailabilityStore.getState().availability[agent] === false) fail()
  if (account === undefined) return { agentId: agent }
  if (!valid(account)) fail()
  const choice = handles.get(account)
  if (choice?.agentId !== agent) fail()
  return choice
}

// Check the selected folder and the profile's actual config directory in
// native code. Refresh can invalidate a handle; resolve again at commit.
export async function inspectLaunch(cwd: string, choice: Choice) {
  const { agentId, accountId } = choice
  const [inspection] = await Promise.all([
    inspectSavedWorkspace(cwd, [{ cwd, agentId, accountId: accountId ?? undefined }]),
    useAgentAccountsStore.getState().refresh(),
    useAgentAvailabilityStore.getState().refresh(),
  ]).catch(fail)
  const pane = inspection.panes[0]
  if (!inspection.rootAvailable || !pane?.directoryAvailable || pane.accountAvailable !== true) fail()
}
