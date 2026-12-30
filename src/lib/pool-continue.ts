/**
 * The one prompt Swarmterm sends after an account pool switch (SWA-114).
 * Fixed English (user decision 2026-12-11): it is typed into the agent, so
 * it must not depend on the UI language, and it never quotes anything from
 * the conversation. `undefined` = send nothing: a pane that was idle with no
 * open work just runs on the new account until the user types.
 */
import type { PoolRotation } from '@/lib/pool-rotation'
import { poolHandoffsCurrent } from '@/tauri/pool'

const MOVED = 'Swarmterm moved this session to another account because the previous one reached its usage limit.'
const RESET = 'The usage limit of this account has reset.'
const CUT_OFF = 'Your previous turn was cut off by the limit.'

/** `after`: `moved` = the pool switched the pane (SWA-114); `reset` = the
 *  pane waited and resumes on its own account (SWA-115). One builder, so both
 *  paths agree on when to send nothing and on the handoff wording. */
export function continuePromptFor(r: Pick<PoolRotation, 'trigger' | 'handoffs' | 'handoffDir'>, after: 'moved' | 'reset' = 'moved'): string | undefined {
  const hard = r.trigger === 'hard-limit'
  if (!hard && r.handoffs === 'not-needed') return undefined
  const parts = [after === 'moved' ? MOVED : RESET]
  if (hard) parts.push(CUT_OFF)
  parts.push(
    r.handoffs === 'written' && r.handoffDir
      ? `Read the handoff files in \`${r.handoffDir}\`, then continue the work.`
      : 'Check the state of your last step first, then continue.'
  )
  return parts.join(' ')
}

/** A sent notice is only a request. Validate the actual files and their
 * session directory before pointing a continuation at them. An old saved
 * wait without a notice time takes the ordinary last-step fallback. */
export async function verifiedContinuePrompt(
  r: Pick<PoolRotation, 'trigger' | 'handoffs' | 'handoffDir' | 'sessionId' | 'noticeAt'>,
  after: 'moved' | 'reset',
  verify = poolHandoffsCurrent
): Promise<string | undefined> {
  if (r.handoffs !== 'written') return continuePromptFor(r, after)
  const actual = r.sessionId && r.noticeAt && r.handoffDir
    ? await verify(r.sessionId, r.noticeAt).catch(() => null) : null
  return continuePromptFor(actual && actual === r.handoffDir ? r : { ...r, handoffs: 'none' }, after)
}
