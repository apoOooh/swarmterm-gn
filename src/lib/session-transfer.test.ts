import { describe, expect, it } from 'vitest'
import { bindResumeTransfers, carryResumePanes, retargetResumePanes } from './session-transfer'

const pane = (sessionId: string, accountId?: string) => ({ agentId: 'claude-code', sessionId, cwd: 'C:/w', accountId })

describe('retargetResumePanes', () => {
  it('moves only panes whose chosen subscription differs and remembers the source', () => {
    const out = retargetResumePanes([pane('a', 'p1'), pane('b'), pane('c', 'p1')], { a: 'p2', b: 'p1', c: 'p1' }, p => p.sessionId)
    expect(out).toEqual([
      { ...pane('a', 'p2'), fromAccountId: 'p1' },
      { ...pane('b', 'p1'), fromAccountId: undefined },
      pane('c', 'p1')
    ])
  })

  it('null targets the default profile and missing entries keep the session where it is', () => {
    const out = retargetResumePanes([pane('a', 'p1'), pane('b', 'p1')], { a: null }, p => p.sessionId)
    expect(out).toEqual([{ ...pane('a', undefined), fromAccountId: 'p1' }, pane('b', 'p1')])
  })
})

function inventory() {
  const statuses: Record<string, { state: 'connected'; identity: string }> = {}
  return { statuses, error: null, accounts: ['p1', 'p2'].map(id => ({
    id, name: id, agentId: 'claude-code' as const, configDir: 'C:/' + id,
  })), refreshStatus: async (agent: string, id?: string) =>
    (statuses[agent + ':' + (id ?? '')] = { state: 'connected' as const, identity: id ?? 'default' }) }
}

describe('carryResumePanes', () => {
  it('pins the original login across worktree setup and staging', async () => {
    const rows = [{ ...pane('ok', 'p2'), moved: true, fromAccountId: 'p1' }]
    const state = inventory()
    const bindings = await bindResumeTransfers(rows, () => state)
    const guard = bindings.get(rows[0])!
    expect(guard.binding?.profiles).toEqual({ from: 'C:/p1', to: 'C:/p2' })
    expect(guard.canCommit()).toBe(true)
    state.statuses['claude-code:p2'].identity = 'replacement'
    expect(guard.canCommit()).toBe(false)
    let invoked = false
    const result = await carryResumePanes(rows, async () => { invoked = true; return true }, bindings)
    expect(invoked).toBe(false)
    expect(result.panes[0].accountId).toBe('p1')
  })

  it('copies moved panes, leaves the rest, and keeps a failed copy on its original subscription', async () => {
    const calls: string[] = []
    const transfer = async (_a: string, id: string, from?: string, to?: string, _approved?: unknown, cwd?: string): Promise<boolean> => {
      expect(cwd).toBe('C:/w')
      calls.push(`${id}:${from ?? 'default'}->${to ?? 'default'}`)
      if (id === 'bad') throw new Error('disk full')
      return true
    }
    const rows = [
      { ...pane('ok', 'p2'), moved: true, fromAccountId: 'p1' },
      { ...pane('bad', 'p2'), moved: true, fromAccountId: undefined },
      { ...pane('stay', 'p1'), moved: false }
    ]
    const state = inventory()
    const { panes, failed } = await carryResumePanes(rows, transfer, await bindResumeTransfers(rows, () => state))
    expect(calls).toEqual(['ok:p1->p2', 'bad:default->p2'])
    expect(panes).toEqual([pane('ok', 'p2'), pane('bad', undefined), pane('stay', 'p1')])
    expect(failed).toEqual(['Error: disk full'])
  })

  it('keeps a pane whose session has no transcript on its original subscription', async () => {
    const rows = [{ ...pane('empty', 'p2'), moved: true, fromAccountId: 'p1' }]
    const state = inventory()
    const { panes, failed } = await carryResumePanes(rows, async () => false, await bindResumeTransfers(rows, () => state))
    expect(panes).toEqual([pane('empty', 'p1')])
    expect(failed).toEqual(['Error: Session not found in the source subscription'])
  })
})
