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

type Header = { version: string; model: TranscriptModel | null; dirty: boolean }

export async function remoteModel(agentId: string, sessionId: string, accountId: string | undefined,
  previous: string | undefined, watched: boolean, observe: (header: Header) => void) {
  const header = await invoke<Header | null>('remote_model', { agentId, sessionId, accountId, previous, watched })
  if (header) observe(header)
  return header?.model
}

export function remoteCodexUsage(sessionId: string, accountId?: string, previous?: string) {
  return invoke<[string, AccountUsage | null, string] | null>('remote_codex_usage', { sessionId, accountId, previous })
}
