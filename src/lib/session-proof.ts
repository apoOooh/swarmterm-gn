/**
 * A Claude pane that outlived an app restart may have moved to another
 * conversation than the one it was started with, so it is restored as
 * `unverifiedSession`: no account switch, no pool move. Claude's own live
 * record proves the conversation (`terminal_live_session`). Until it does, or
 * the CLI reports in by itself with the next message, ask again, ever less
 * often: a Claude Code without the record would otherwise be asked for good.
 */
export interface ProofTarget {
  terminalId: string
  spawnId: string
  agentId: string
  accountId?: string
}

export interface ProofDeps {
  now: () => number
  /** Unverified Claude panes with a live process. */
  targets: () => ProofTarget[]
  lookup: (t: ProofTarget) => Promise<string | null>
  /** `t` is still unverified, on the same process and account. */
  record: (t: ProofTarget, sessionId: string) => void
}

const FIRST_MS = 2_000
const MAX_MS = 60_000

export function createSessionProofs(deps: ProofDeps): { tick: () => Promise<void> } {
  const waits = new Map<string, { spawnId: string; at: number; delay: number; busy: boolean }>()
  const same = (a: ProofTarget) => deps.targets().some(b =>
    a.terminalId === b.terminalId && a.spawnId === b.spawnId && a.agentId === b.agentId && a.accountId === b.accountId)

  const ask = async (t: ProofTarget): Promise<void> => {
    let w = waits.get(t.terminalId)
    if (!w || w.spawnId !== t.spawnId) {
      w = { spawnId: t.spawnId, at: 0, delay: FIRST_MS, busy: false }
      waits.set(t.terminalId, w)
    }
    if (w.busy || deps.now() < w.at) return
    w.busy = true
    const id = await deps.lookup(t).catch(() => null)
    w.busy = false
    w.at = deps.now() + w.delay
    w.delay = Math.min(w.delay * 2, MAX_MS)
    // The CLI may have reported a newer conversation during the lookup.
    if (id !== null && same(t)) deps.record(t, id)
  }

  return {
    tick: async () => {
      const targets = deps.targets()
      for (const id of waits.keys()) if (!targets.some(t => t.terminalId === id)) waits.delete(id)
      await Promise.all(targets.map(ask))
    }
  }
}
