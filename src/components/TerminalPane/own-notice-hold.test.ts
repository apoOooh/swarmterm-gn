import { beforeEach, describe, expect, it, vi } from 'vitest'
import { noteOwnDraft } from '@/lib/own-draft'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import { snapshot } from './account-switch-runtime'

const reg = vi.hoisted(() => ({ input: {} as Record<string, unknown>, keys: 0, spawn: 's' }))
vi.mock('@/lib/terminal-registry', () => ({
  getKeyEventCount: () => reg.keys,
  getTerminalSpawnId: () => reg.spawn,
  getTerminalGeneration: () => 1,
  getRemoteInput: () => reg.input,
  getRemoteScreen: () => ({}),
  isTerminalMounted: () => true,
  paneHasPromptDraft: () => true
}))

const BODY = 'Swarmterm: this account is close to its limit. Then end your turn.'
const shows = (text: string, more: object = {}, composer: object = {}) => {
  reg.input = { input: 'wait', composer: { empty: false, text, ...composer }, ...more }
}

describe('our own unsent pool notice', () => {
  beforeEach(() => {
    Object.assign(reg, { keys: 0, spawn: 's' })
    useTerminalTypingStore.setState({ dirty: {}, inputRev: {}, lastKeyAt: {} })
    noteOwnDraft('t', { spawnId: 's', revision: 0, body: BODY })
  })

  it.each([
    ['whole', BODY, {}],
    ['wrapped', 'Swarmterm: this account is close\n  to its limit. Then end your turn.', {}],
    ['what clearing left', 'Swarmterm: this account is close to its', {}],
    ['the middle of a scrolled field', 'close to its limit.', { scrolled: true }]
  ])('does not hold the switch: %s', (_name, text, composer) => {
    shows(text, {}, composer)
    expect(snapshot('t').draft).toBe(false)
  })

  it('holds for anything that may be the user\'s', () => {
    shows('close to its limit.')
    expect(snapshot('t').draft).toBe(true)
    shows('Please fix the tests')
    expect(snapshot('t').draft).toBe(true)
    shows(BODY, { queue: { view: 'x' } })
    expect(snapshot('t').draft).toBe(true)
    shows(BODY, { menu: true })
    expect(snapshot('t').draft).toBe(true)
    shows(BODY)
    useTerminalTypingStore.setState({ dirty: { t: true } })
    expect(snapshot('t').draft).toBe(true)
  })

  it('holds after any input or in a new process', () => {
    shows(BODY)
    reg.keys = 1
    expect(snapshot('t').draft).toBe(true)
    reg.keys = 0
    noteOwnDraft('t', { spawnId: 's', revision: 0, body: BODY })
    reg.spawn = 'other'
    expect(snapshot('t').draft).toBe(true)
  })
})
