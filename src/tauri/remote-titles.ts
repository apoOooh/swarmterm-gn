import { invoke } from '@tauri-apps/api/core'

// Both the input and result stay on the desktop. Only a display label
// belongs on the wire, never the profile, working directory or session ID.
export type TitleTarget = {
  agentId: string
  sessionId: string
  accountId?: string
  cwd: string
}

export function remoteSessionTitles(targets: TitleTarget[]): Promise<(string | null)[]> {
  return invoke('remote_session_titles', { targets })
}
