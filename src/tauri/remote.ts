import { invoke } from '@tauri-apps/api/core'
import type { AgentTree, Page, ToolDetail } from '@/remote/protocol'

export function remoteSecret(save?: string): Promise<string> {
  return invoke('remote_secret', save === undefined ? undefined : { save })
}

export function remoteAgentTree(
  agentId: string, sessionId: string, accountId?: string, branch?: string, before?: string,
): Promise<AgentTree> {
  return invoke('remote_agent_tree', { agentId, sessionId, accountId, branch, before })
}

export function remoteThreadUpdate(
  agentId: string,
  sessionId: string,
  accountId?: string,
  previous?: string,
  before?: string,
): Promise<[string, Page | null]> {
  return invoke('remote_thread_update', { agentId, sessionId, accountId, previous, before })
}

export function remoteToolDetail(
  agentId: string,
  sessionId: string,
  accountId: string | undefined,
  detail: string,
): Promise<ToolDetail> {
  return invoke('remote_tool_detail', { agentId, sessionId, accountId, detail })
}

export type RecentSession = { sessionId: string; title: string; updatedAtMs: number }
export type RecentListing = {
  sessions: RecentSession[]
  /** IDs of sessions of this folder that could not be verified. */
  omitted: string[]
  /** A limit was reached or a file could not be assigned to any folder. */
  partial: boolean
}

export function remoteRecentSessions(
  folder: string,
  agentId: string,
  accountId?: string,
): Promise<RecentListing> {
  return invoke('remote_catalog', { folder, agentId, accountId })
}

export function remoteRecentThread(
  folder: string,
  agentId: string,
  sessionId: string,
  accountId?: string,
  before?: string,
  revision?: string,
): Promise<Page> {
  return invoke('remote_catalog', { folder, agentId, sessionId, accountId, before, revision })
}

export function remoteRecentToolDetail(
  folder: string,
  agentId: string,
  sessionId: string,
  accountId: string | undefined,
  detail: string,
  revision?: string,
): Promise<ToolDetail> {
  return invoke('remote_catalog', { folder, agentId, sessionId, accountId, detail, revision })
}
