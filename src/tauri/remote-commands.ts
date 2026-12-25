import type { AccountUsage } from '@/lib/account-usage'
import { invoke } from '@tauri-apps/api/core'
import type { CliCatalog } from '@/remote/protocol'
import type { FileTarget } from './remote-files'

/** Starts the installed CLI without a prompt. Null when it cannot answer. */
export function remoteCommands(target: FileTarget, agentId: string, accountId?: string) {
  return invoke<CliCatalog | null>('remote_commands', { ...target, agentId, accountId })
}

/** A null model means the CLI switched to one the reader cannot name. */
export type TranscriptModel = { model: string | null; effort: string | null }

export function remoteModel(agentId: string, sessionId: string, accountId?: string) {
  return invoke<TranscriptModel | null>('remote_model', { agentId, sessionId, accountId })
}

export function remoteCodexUsage(sessionId: string, accountId?: string, previous?: string) {
  return invoke<[string, AccountUsage | null] | null>('remote_codex_usage', { sessionId, accountId, previous })
}
