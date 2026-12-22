import { remoteToolDetail } from '@/tauri/remote'
import { observeProfile } from './profile'
import { fail, type Request, type Response } from './protocol'

export const DETAIL_UNAVAILABLE = 'Details unavailable. Check the conversation on your PC.'

/**
 * One tool row of a live or saved conversation. The caller resolves the
 * session and supplies the same ownership guard as for a page. The handle
 * was issued with that page and only the native reader can interpret it.
 */
export async function readToolDetail(
  { id, detail }: Request,
  { agentId, sessionId, accountId }: { agentId: string; sessionId: string; accountId?: string },
  guard: () => void,
): Promise<Response> {
  const profile = observeProfile(agentId, accountId)
  try {
    const tool = await remoteToolDetail(agentId, sessionId, accountId, detail ?? fail()).catch(() => undefined)
    guard()
    if (profile && !profile.current()) fail()
    return tool ? { id, tool } : { id, error: DETAIL_UNAVAILABLE }
  } finally {
    profile?.unsubscribe()
  }
}
