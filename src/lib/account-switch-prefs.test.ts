import { describe, expect, it } from 'vitest'
import { RESUME_AFTER_SWITCH_KEY, RESUME_FULL_ENV, readResumeAfterSwitch, resumeEnv } from './account-switch-prefs'

const storage = (value: string | null) => ({ getItem: (key: string) => (key === RESUME_AFTER_SWITCH_KEY ? value : null) })

describe('resume after switch', () => {
  it('resumes the full session by default', () => {
    expect(readResumeAfterSwitch(storage(null))).toBe('full')
    expect(readResumeAfterSwitch(undefined)).toBe('full')
    expect(readResumeAfterSwitch(storage('nonsense'))).toBe('full')
    expect(readResumeAfterSwitch(storage('ask'))).toBe('ask')
  })

  it('raises the thresholds only for a carried Claude Code session in full mode', () => {
    expect(resumeEnv('full', 'claude-code', true)).toEqual(RESUME_FULL_ENV)
    expect(resumeEnv('ask', 'claude-code', true)).toBeUndefined()
    expect(resumeEnv('full', 'codex', true)).toBeUndefined()
    expect(resumeEnv('full', 'claude-code', false)).toBeUndefined()
  })

  it('sends digits only, which is all the backend accepts', () => {
    for (const value of Object.values(RESUME_FULL_ENV)) expect(value).toMatch(/^\d{1,12}$/)
  })
})
