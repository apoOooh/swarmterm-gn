import { describe, expect, it } from 'vitest'
import { continuePromptFor, verifiedContinuePrompt } from './pool-continue'

describe('continuePromptFor', () => {
  it('only directs the agent to independently verified files from this notice', async () => {
    const r = { trigger: 'threshold' as const, handoffs: 'written' as const, sessionId: 's', noticeAt: 12, handoffDir: 'C:/h/s' }
    const verify = async (s: string, at: number) => s === 's' && at === 12 ? r.handoffDir : null
    expect(await verifiedContinuePrompt(r, 'moved', verify)).toContain('Read the handoff files')
    for (const change of [{ noticeAt: undefined }, { sessionId: 'other' }, { handoffDir: 'D:/wrong' }]) {
      expect(await verifiedContinuePrompt({ ...r, ...change }, 'reset', verify)).toContain('Check the state')
    }
    expect(await verifiedContinuePrompt(r, 'moved', async () => { throw Error('ipc') })).toContain('Check the state')
  })

  it('points at the handoff files when they were written', () => {
    expect(continuePromptFor({ trigger: 'threshold', handoffs: 'written', handoffDir: 'C:/h/x' })).toBe(
      'Swarmterm moved this session to another account because the previous one reached its usage limit. Read the handoff files in `C:/h/x`, then continue the work.'
    )
  })

  it('asks to check the last step without handoffs', () => {
    expect(continuePromptFor({ trigger: 'threshold', handoffs: 'none', handoffDir: 'C:/h/x' })).toBe(
      'Swarmterm moved this session to another account because the previous one reached its usage limit. Check the state of your last step first, then continue.'
    )
    expect(continuePromptFor({ trigger: 'threshold', handoffs: 'written' })).toMatch(/Check the state/)
  })

  it('mentions the cut-off turn after a hard limit, even without open work marked', () => {
    const text = continuePromptFor({ trigger: 'hard-limit', handoffs: 'not-needed' })
    expect(text).toBe(
      'Swarmterm moved this session to another account because the previous one reached its usage limit. Your previous turn was cut off by the limit. Check the state of your last step first, then continue.'
    )
    expect(continuePromptFor({ trigger: 'hard-limit', handoffs: 'written', handoffDir: 'D:/x' })).toMatch(/cut off by the limit\. Read the handoff files in `D:\/x`/)
  })

  it('sends nothing for an idle pane without open work', () => {
    expect(continuePromptFor({ trigger: 'threshold', handoffs: 'not-needed' })).toBeUndefined()
    expect(continuePromptFor({ trigger: 'blocked', handoffs: 'not-needed' })).toBeUndefined()
  })

  it('builds the reset-wait prompt (same account) from the same rules', () => {
    expect(continuePromptFor({ trigger: 'threshold', handoffs: 'written', handoffDir: 'C:/h' }, 'reset')).toBe(
      'The usage limit of this account has reset. Read the handoff files in `C:/h`, then continue the work.'
    )
    expect(continuePromptFor({ trigger: 'hard-limit', handoffs: 'none' }, 'reset')).toBe(
      'The usage limit of this account has reset. Your previous turn was cut off by the limit. Check the state of your last step first, then continue.'
    )
    // A pane parked without open work (blocked while idle) gets no prompt.
    expect(continuePromptFor({ trigger: 'blocked', handoffs: 'not-needed' }, 'reset')).toBeUndefined()
  })
})
