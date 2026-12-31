import { describe, expect, it, vi } from 'vitest'
import { createSessionProofs, type ProofTarget } from './session-proof'

function setup() {
  const pane: ProofTarget = { terminalId: 't', spawnId: 's1', agentId: 'claude-code', accountId: 'a' }
  const s = { now: 0, targets: [pane] }
  const lookup = vi.fn(async (_: ProofTarget): Promise<string | null> => null)
  const record = vi.fn(() => { s.targets = [] })
  return { s, pane, lookup, record, ...createSessionProofs({ now: () => s.now, targets: () => s.targets, lookup, record }) }
}

describe('session proof after an app restart', () => {
  it('records the conversation Claude has open and stops asking', async () => {
    const t = setup()
    t.lookup.mockResolvedValue('id')
    await t.tick()
    expect(t.record).toHaveBeenCalledExactlyOnceWith(t.pane, 'id')
    t.s.now = 1e6
    await t.tick()
    expect(t.lookup).toHaveBeenCalledTimes(1)
  })

  it('keeps asking without a proof, ever less often', async () => {
    const t = setup()
    t.lookup.mockRejectedValueOnce(new Error('ipc'))
    for (; t.s.now < 600_000; t.s.now += 1000) await t.tick()
    expect(t.lookup.mock.calls.length).toBeGreaterThan(10)
    expect(t.lookup.mock.calls.length).toBeLessThan(18)
    expect(t.record).not.toHaveBeenCalled()
    // A new process starts over at once.
    t.s.targets = [{ ...t.pane, spawnId: 's2' }]
    t.lookup.mockResolvedValueOnce('id')
    await t.tick()
    expect(t.record).toHaveBeenCalledTimes(1)
  })

  it('drops an answer once the pane reported itself, restarted or changed its account', async () => {
    for (const next of [[], [{ spawnId: 's2' }], [{ accountId: 'b' }]]) {
      const t = setup()
      let answer!: (id: string) => void
      t.lookup.mockReturnValue(new Promise(r => { answer = r }))
      const pending = t.tick()
      await t.tick()
      expect(t.lookup).toHaveBeenCalledTimes(1)
      t.s.targets = next.map(o => ({ ...t.pane, ...o }))
      answer('id')
      await pending
      expect(t.record).not.toHaveBeenCalled()
    }
  })
})
