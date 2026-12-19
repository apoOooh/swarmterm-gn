import { invoke } from '@tauri-apps/api/core'
import type { AgentThread } from './sessions'

export function remoteSecret(save?: string): Promise<string> {
  return invoke('remote_secret', save === undefined ? undefined : { save })
}

export function remoteThreadUpdate(
  agentId: string,
  sessionId: string,
  accountId?: string,
  previous?: string,
): Promise<[string, AgentThread | null]> {
  return invoke('remote_thread_update', { agentId, sessionId, accountId, previous })
}

export type RecentSession = { sessionId: string; title: string; updatedAtMs: number }

export function remoteRecentSessions(
  folder: string,
  agentId: string,
  accountId?: string,
): Promise<RecentSession[]> {
  return invoke('remote_catalog', { folder, agentId, accountId })
}

export function remoteRecentThread(
  folder: string,
  agentId: string,
  sessionId: string,
  accountId?: string,
): Promise<AgentThread> {
  return invoke('remote_catalog', { folder, agentId, sessionId, accountId })
}
