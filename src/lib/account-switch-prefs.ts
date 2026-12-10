/**
 * How a pane resumes its conversation after a subscription switch (SWA-110).
 * Claude Code asks "Resume from summary / full session" for large or old
 * sessions; after a switch the user already chose to keep the conversation,
 * so by default Swarmterm resumes it in full without that question.
 *
 * `full` passes the CLI's resume thresholds raised for THAT respawn only
 * (`resumeEnv`); `ask` leaves the CLI's own menu in place. The variables are
 * undocumented and version-dependent: a CLI that ignores them shows its menu
 * as before, which is the same as `ask`.
 */
export type ResumeAfterSwitch = 'full' | 'ask'

export const RESUME_AFTER_SWITCH_KEY = 'swarmterm.resumeAfterSwitch'

/** Raised far beyond any real session; Rust accepts only these names, digits only. */
export const RESUME_FULL_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_RESUME_TOKEN_THRESHOLD: '1000000000',
  CLAUDE_CODE_RESUME_THRESHOLD_MINUTES: '1000000000'
}

export function readResumeAfterSwitch(storage: Pick<Storage, 'getItem'> | undefined): ResumeAfterSwitch {
  return storage?.getItem(RESUME_AFTER_SWITCH_KEY) === 'ask' ? 'ask' : 'full'
}

/** Extra env for the respawn that resumes a switched session, if any. */
export function resumeEnv(mode: ResumeAfterSwitch, agentId: string, carried: boolean): Record<string, string> | undefined {
  return mode === 'full' && carried && agentId === 'claude-code' ? { ...RESUME_FULL_ENV } : undefined
}
