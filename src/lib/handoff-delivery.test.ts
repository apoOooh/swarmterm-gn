import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const reg = vi.hoisted(() => ({
  deliverPromptToTerminal: vi.fn(),
  submitTerminalPrompt: vi.fn(),
  writeTerminalChecked: vi.fn(async (_id: string, _spawn: string, _text: string) => {}),
  resetTerminalInputSegment: vi.fn(),
  getTerminalSpawnId: vi.fn(() => 's'),
  getTerminalDraftInfo: vi.fn(() => ({ bracketed: true, composing: false })),
  paneHasPromptDraft: vi.fn(() => false),
  getKeyEventCount: vi.fn(() => 0),
  getRemoteInput: vi.fn((_id: string, text?: string) => ({
    input: 'message', context: '❯', cols: 120, composer: { empty: text === undefined }
  })),
  getTerminalGeneration: vi.fn(() => 1 as number | undefined),
  getTerminalStatus: vi.fn(() => ({ kind: 'running' }))
}))
vi.mock('@/lib/terminal-registry', () => reg)
vi.mock('@/tauri/terminal', () => ({ isTerminalAgentAlive: vi.fn(async () => false), writeTerminalChecked: reg.writeTerminalChecked }))

import { deliverHandoffBrief } from './handoff-delivery'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'

const ID = 't1'

function callbacks() {
  return { held: vi.fn(), delivered: vi.fn(), pasted: vi.fn(), failed: vi.fn() }
}

async function run(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
}

describe('deliverHandoffBrief liveness proof', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    Object.values(reg).forEach((f) => f.mockClear())
    // The screen detector says idle: exactly what a CLI that exited back to
    // PowerShell looks like.
    useAgentStateStore.setState({ byId: { [ID]: { state: 'idle' } as never } })
  })
  afterEach(() => vi.useRealTimers())

  it('does not paste when the agent process is gone though the screen looks idle', async () => {
    const cb = callbacks()
    deliverHandoffBrief(ID, 1, 'brief', cb, async () => false)
    await run(10_000)
    expect(reg.deliverPromptToTerminal).not.toHaveBeenCalled()
    expect(cb.failed).toHaveBeenCalledOnce()
    expect(cb.failed.mock.calls[0][0]).toMatch(/not running/)
  })

  it('fails closed when the probe errors', async () => {
    const cb = callbacks()
    deliverHandoffBrief(ID, 1, 'brief', cb, () => Promise.reject(new Error('ipc')))
    await run(10_000)
    expect(reg.deliverPromptToTerminal).not.toHaveBeenCalled()
    expect(cb.failed).toHaveBeenCalledOnce()
  })

  it('withholds Enter when the agent dies between paste and submit', async () => {
    const cb = callbacks()
    let alive = true
    const probe = vi.fn(async () => {
      const now = alive
      alive = false
      return now
    })
    deliverHandoffBrief(ID, 1, 'brief', cb, probe)
    await run(10_000)
    expect(reg.deliverPromptToTerminal).toHaveBeenCalledOnce()
    expect(reg.submitTerminalPrompt).not.toHaveBeenCalled()
    expect(cb.pasted).toHaveBeenCalledOnce()
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('pastes and submits when the agent is proven alive both times', async () => {
    const cb = callbacks()
    deliverHandoffBrief(ID, 1, 'brief', cb, async () => true)
    await run(10_000)
    expect(reg.deliverPromptToTerminal).toHaveBeenCalledOnce()
    expect(reg.submitTerminalPrompt).toHaveBeenCalledOnce()
    expect(cb.delivered).toHaveBeenCalledOnce()
  })

  it('cancelling during the probe sends nothing', async () => {
    const cb = callbacks()
    let resolve: (v: boolean) => void = () => {}
    const probe = () => new Promise<boolean>((r) => (resolve = r))
    const cancel = deliverHandoffBrief(ID, 1, 'brief', cb, probe)
    await run(4_000)
    cancel()
    resolve(true)
    await run(5_000)
    expect(reg.deliverPromptToTerminal).not.toHaveBeenCalled()
  })
})

describe('guarded pool messages', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    Object.values(reg).forEach(f => f.mockReset())
    useAgentStateStore.setState({ byId: { [ID]: { state: 'idle' } as never } })
  })
  afterEach(() => vi.useRealTimers())

  it('pins paste and Enter to the same spawn and reads back the exact message', async () => {
    const cb = callbacks()
    const beforeWrite = vi.fn(() => true)
    deliverHandoffBrief(ID, 1, 'brief', cb, async () => true, { pool: true, beforeWrite })
    await run(5000)
    expect(beforeWrite).toHaveBeenCalledOnce()
    expect(beforeWrite.mock.invocationCallOrder[0]).toBeLessThan(reg.writeTerminalChecked.mock.invocationCallOrder[0])
    expect(reg.writeTerminalChecked.mock.calls).toEqual([[ID, 's', '\x1b[200~brief\x1b[201~'], [ID, 's', '\r']])
    expect(reg.getRemoteInput).toHaveBeenCalledWith(ID, 'brief')
    expect(cb.delivered).toHaveBeenCalledOnce()
    expect(reg.submitTerminalPrompt).not.toHaveBeenCalled()
  })

  it.each([['close to its limit. Then end your turn.', true, true], ['close to its limit. Then', true, false],
    ['another text', true, false], ['close to its limit. Then end your turn.', undefined, false]])(
    'submits a notice whose start scrolled out of a narrow pane only once its end shows: %s, scrolled %s', async (shown, scrolled, sent) => {
      const cb = callbacks()
      const empty = { input: 'message', context: '❯ auto', cols: 44, composer: { empty: true, text: '' } }
      reg.getRemoteInput.mockImplementation((_id: string, text?: string) => (text === undefined && !reg.writeTerminalChecked.mock.calls.length
        ? empty : { ...empty, input: 'wait', context: '', composer: { empty: false, text: shown, scrolled } }) as never)
      deliverHandoffBrief(ID, 1, 'Swarmterm: this account is close to its limit. Then end your turn.', cb, async () => true, { pool: true })
      await run(8000)
      expect(reg.writeTerminalChecked).toHaveBeenCalledTimes(sent ? 2 : 1)
      expect(cb.delivered).toHaveBeenCalledTimes(sent ? 1 : 0)
      expect(cb.pasted).toHaveBeenCalledTimes(sent ? 0 : 1)
    })

  it('does not consume a held wait and never writes when the final check refuses', async () => {
    const cb = callbacks()
    const beforeWrite = vi.fn(() => false)
    reg.paneHasPromptDraft.mockReturnValue(true)
    deliverHandoffBrief(ID, 1, 'brief', cb, async () => true, { pool: true, beforeWrite })
    await run(5000)
    expect(beforeWrite).not.toHaveBeenCalled()
    reg.paneHasPromptDraft.mockReturnValue(false)
    await run(5000)
    expect(beforeWrite).toHaveBeenCalledOnce()
    expect(reg.writeTerminalChecked).not.toHaveBeenCalled()
    expect(cb.failed).toHaveBeenCalledOnce()
  })

  it.each(['cancel', 'typing', 'broadcast', 'restart', 'draft', 'session', 'blocked', 'dead'])('rechecks after claim during %s', async mode => {
    const cb = callbacks()
    let valid = true
    let alive = true
    const cancel = deliverHandoffBrief(ID, 1, '', cb, async () => alive, {
      pool: true, valid: () => valid, beforePaste: async () => {
        if (mode === 'cancel') cancel()
        if (mode === 'typing') reg.getKeyEventCount.mockReturnValue(1)
        if (mode === 'broadcast') useTerminalTypingStore.getState().noteInput(ID, '\x1b[B')
        if (mode === 'restart') reg.getTerminalSpawnId.mockReturnValue('s2')
        if (mode === 'draft') reg.paneHasPromptDraft.mockReturnValue(true)
        if (mode === 'session') valid = false
        if (mode === 'blocked') useAgentStateStore.setState({ byId: { [ID]: { state: 'blocked' } as never } })
        if (mode === 'dead') alive = false
        return 'notice'
      }
    })
    await run(5000)
    expect(reg.writeTerminalChecked).not.toHaveBeenCalled()
    expect(cb.delivered).not.toHaveBeenCalled()
    expect(cb.failed).toHaveBeenCalledTimes(mode === 'cancel' ? 0 : 1)
  })

  it.each(['draft', 'menu', 'ime', 'unframed'])('never writes into an unsafe field (%s)', async mode => {
    const cb = callbacks()
    if (mode === 'draft') reg.paneHasPromptDraft.mockReturnValue(true)
    if (mode === 'menu') reg.getRemoteInput.mockReturnValue({ ...reg.getRemoteInput(ID), input: 'answer' })
    if (mode === 'ime') reg.getTerminalDraftInfo.mockReturnValue({ bracketed: true, composing: true })
    if (mode === 'unframed') reg.getTerminalDraftInfo.mockReturnValue({ bracketed: false, composing: false })
    deliverHandoffBrief(ID, 1, 'brief', cb, async () => true, { pool: true })
    await run(125_000)
    expect(reg.writeTerminalChecked).not.toHaveBeenCalled()
    expect(cb.failed).toHaveBeenCalledOnce()
  })

  it.each(['paste', 'submit', 'changed field', 'user key', 'broadcast', 'cancel'])('never reports delivery after %s fails', async mode => {
    const cb = callbacks()
    reg.writeTerminalChecked.mockImplementation(async (_id, _spawn, data) => {
      if (mode === 'paste' || (mode === 'submit' && data === '\r')) throw Error('rejected')
      if (mode === 'changed field') reg.getRemoteInput.mockReturnValue({ ...reg.getRemoteInput(ID), input: 'wait' })
      if (mode === 'user key') reg.getKeyEventCount.mockReturnValue(1)
      if (mode === 'broadcast') useTerminalTypingStore.getState().noteInput(ID, '\r', true)
      if (mode === 'cancel') cancel()
    })
    const cancel = deliverHandoffBrief(ID, 1, 'brief', cb, async () => true, { pool: true })
    await run(5000)
    expect(reg.writeTerminalChecked).toHaveBeenCalledTimes(mode === 'submit' ? 2 : 1)
    expect(cb.delivered).not.toHaveBeenCalled()
    if (mode === 'paste') expect(cb.failed).toHaveBeenCalledOnce()
    else if (mode !== 'cancel') expect(cb.pasted).toHaveBeenCalledOnce()
  })
})

describe('deliverHandoffBrief beforePaste (SWA-113)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    Object.values(reg).forEach((f) => f.mockClear())
    useAgentStateStore.setState({ byId: { [ID]: { state: 'idle' } as never } })
  })
  afterEach(() => vi.useRealTimers())

  it('writes nothing when the claim returns null (the hook delivered)', async () => {
    const cb = { ...callbacks(), skipped: vi.fn() }
    const beforePaste = vi.fn(async () => null)
    deliverHandoffBrief(ID, 1, '', cb, async () => true, { beforePaste })
    await run(10_000)
    expect(beforePaste).toHaveBeenCalledOnce()
    expect(reg.deliverPromptToTerminal).not.toHaveBeenCalled()
    expect(reg.submitTerminalPrompt).not.toHaveBeenCalled()
    expect(cb.skipped).toHaveBeenCalledOnce()
    expect(cb.delivered).not.toHaveBeenCalled()
  })

  it('pastes the claimed text instead of the placeholder', async () => {
    const cb = callbacks()
    deliverHandoffBrief(ID, 1, '', cb, async () => true, { beforePaste: async () => 'notice' })
    await run(10_000)
    expect(reg.deliverPromptToTerminal).toHaveBeenCalledWith(ID, 'notice')
    expect(cb.delivered).toHaveBeenCalledOnce()
  })

  it('a failed claim writes nothing', async () => {
    const cb = callbacks()
    deliverHandoffBrief(ID, 1, '', cb, async () => true, { beforePaste: () => Promise.reject(new Error('ipc')) })
    await run(10_000)
    expect(reg.deliverPromptToTerminal).not.toHaveBeenCalled()
    expect(cb.failed).toHaveBeenCalledOnce()
  })
})
