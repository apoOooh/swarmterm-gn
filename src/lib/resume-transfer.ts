import { useAgentAccountsStore } from '@/store/agent-accounts-store'
import { transferAgentSession } from '@/tauri/sessions'
import { bindResumeTransfers } from './session-transfer'

/** The Remote catalog authorizes this exact transfer before calling us.
 * Bind both live logins and recheck the picker scope before publication. */
export async function transferResume(
  folder: string,
  source: { agentId: string; sessionId: string; accountId?: string; revision: string },
  destination: string | undefined,
  valid: () => boolean
): Promise<boolean> {
  try {
    if (!source.revision || destination === source.accountId || !valid()) return false
    const pane = {
      moved: true, cwd: folder, agentId: source.agentId, sessionId: source.sessionId,
      fromAccountId: source.accountId, accountId: destination
    }
    const guard = (await bindResumeTransfers([pane], useAgentAccountsStore.getState)).get(pane)
    if (!guard?.binding) return false
    const canCommit = () => valid() && guard.canCommit()
    if (!canCommit()) return false
    const copied = await transferAgentSession(pane.agentId, pane.sessionId, pane.fromAccountId,
      destination, guard.binding.profiles, folder, { ...guard, revision: source.revision, canCommit })
    return copied && canCommit()
  } catch {
    return false
  }
}
