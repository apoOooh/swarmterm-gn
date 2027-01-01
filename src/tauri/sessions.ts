import { Channel, invoke } from '@tauri-apps/api/core'
import type { TransferGuard, TransferProfiles } from '@/lib/account-switch'
import type { AgentSessionEntry } from '@/lib/agent-sessions'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type { SavedLeaf } from '@/lib/saved-workspaces'
import type { SavedWorkspaceInspection } from '@/lib/saved-workspace-restore'

/** Recent resumable sessions recorded for `folder` by the agent CLIs
 *  themselves. Backend is fail-open: errors surface as an empty list. */
export const listAgentSessions = (folder: string, accountId?: string): Promise<AgentSessionEntry[]> =>
  invoke('list_agent_sessions', { folder, accountId })

/** PC-only metadata. A phone gets connection-local handles, never these IDs. */
export type ResumeProfile = { agentId: string; accountId?: string }
export type ResumeEntry = {
  agentId: string
  sessionId: string
  title: string
  updatedAtMs: number
  accountIds: (string | null)[]
  /** null = Default, absent = no unique owner among the requested members. */
  ownerAccountId?: string | null
  historyId: string
  revision: string
}
export type ResumeListing = {
  sessions: ResumeEntry[]
  cursor?: string
  omitted: { reason: 'oversized' | 'unverified' | 'unavailable' | 'limit'; sessionId?: string }[]
}

export function listResumeCatalog(
  folder: string, profiles: ResumeProfile[], cursor?: string, remote = false,
): Promise<ResumeListing> {
  return invoke('list_resume_catalog', { folder, profiles, cursor, remote })
}

export function verifyResumeSession(
  folder: string, agentId: string, sessionId: string, accountId: string | undefined, revision: string, remote = false,
): Promise<boolean> {
  return invoke('verify_resume_session', { folder, agentId, sessionId, accountId, revision, remote })
}

/** Reopen a transferred transcript under its new profile and compare all
 *  bytes with the original fully verified catalog entry. */
export function verifyResumeCopy(
  folder: string, agentId: string, sessionId: string, accountId: string | undefined, historyId: string, remote = true,
): Promise<boolean> {
  return invoke('verify_resume_session', { folder, agentId, sessionId, accountId, historyId, remote })
}

/** Desktop suggestions only fingerprint the file. Compare the selected
 *  source and the actual destination in full after a transfer. */
export function verifyResumeTransfer(
  folder: string, agentId: string, sessionId: string, fromAccountId: string | undefined,
  toAccountId: string | undefined, revision: string,
): Promise<boolean> {
  return invoke('verify_resume_session', {
    folder, agentId, sessionId, accountId: fromAccountId, revision, remote: false,
    transfer: { accountId: toAccountId ?? null },
  })
}

/** `fresh`: Claude started a new conversation (start, `/clear`): no turn yet. */
export interface AgentSessionEvent { terminalId: string; spawnId: string; agentId: string; sessionId: string; atMs: number; fresh?: boolean }
export const onAgentSession = (handler: (e: AgentSessionEvent) => void): Promise<UnlistenFn> =>
  listen<AgentSessionEvent>('agent:session', event => handler(event.payload))
/** The conversation the Claude Code in this pane has open, by its own live
 *  record. null = not provable (`src-tauri/src/sessions/live.rs`). */
export const terminalLiveSession = (id: string, spawnId: string, accountId?: string): Promise<string | null> =>
  invoke('terminal_live_session', { id, spawnId, accountId: accountId ?? null })
export const inspectSavedWorkspace = (cwd: string, panes: Pick<SavedLeaf, 'cwd' | 'agentId' | 'sessionId' | 'accountId'>[]): Promise<SavedWorkspaceInspection> =>
  invoke('inspect_saved_workspace', { cwd, panes: panes.map(({ cwd, agentId, sessionId, accountId }) => ({ cwd, agentId, sessionId, accountId })) })

export interface ThreadMessage { role: 'user' | 'assistant' | 'tool'; text: string; at?: string }
export interface AgentThread { found: boolean; truncated: boolean; messages: ThreadMessage[] }
/** Read-only conversation of one session (SWA-25), lockstep with
 *  `src-tauri/src/sessions/thread.rs::Thread`. Fail-open: `found: false`. */
export const readAgentThread = (agentId: string, sessionId: string, accountId?: string): Promise<AgentThread> =>
  invoke('read_agent_thread', { agentId, sessionId, accountId })

/** Copy one session into another subscription's store (SWA-64) so it can be
 *  resumed there; the source stays. `undefined` is the default profile. */
/** Resolves false when the session has no transcript yet (nothing to copy). */
export const transferAgentSession = (
  agentId: string, sessionId: string, fromAccountId: string | undefined,
  toAccountId: string | undefined, approved?: TransferProfiles, cwd?: string, guard?: TransferGuard & { revision?: string }
): Promise<boolean> => {
  // Rust asks once after staging. A torn-down renderer, failed check or
  // missed reply must leave the destination unpublished.
  const ready = new Channel<string>()
  ready.onmessage = async ticket => {
    let allowed = false
    try {
      allowed = !guard || ((!guard.checkBackground || await guard.checkBackground()) && guard.canCommit())
    } catch { /* withdraw approval */ }
    void invoke('confirm_session_transfer', { ticket, allowed }).catch(() => { /* native timeout */ })
  }
  return invoke('transfer_agent_session', { ready, request: { agentId, sessionId, fromAccountId: fromAccountId ?? null,
    toAccountId: toAccountId ?? null, approved, cwd, poolId: guard?.poolId, joining: guard?.joining ?? false,
    expectedPool: guard?.binding?.expectedPool, fromIdentity: guard?.binding?.fromIdentity, toIdentity: guard?.binding?.toIdentity,
    revision: guard?.revision } })
}

export const matchesClaudeRecipient = (accountId: string | undefined, target: string, expected: string): Promise<boolean> =>
  invoke('matches_claude_recipient', { accountId: accountId ?? null, target, expected })

/** Lockstep with `src-tauri/src/sessions/share.rs::ShareSettings`. */
export interface SessionShareSettings { claude: boolean; includeDefault: boolean }
export const getSessionShare = (): Promise<SessionShareSettings> => invoke('get_session_share')
export const setSessionShare = (settings: SessionShareSettings): Promise<SessionShareSettings> =>
  invoke('set_session_share', { settings })
