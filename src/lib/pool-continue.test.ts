import { describe, expect, it } from 'vitest'
import { continuePromptFor } from './pool-continue'

describe('continuePromptFor', () => {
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
})
