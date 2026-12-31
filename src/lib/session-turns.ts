/**
 * Has the conversation a pane reported had a turn yet? Claude Code names its
 * session at start, but writes the transcript only with the first turn. An
 * account switch that finds no transcript may restart the pane only when
 * there is provably nothing to lose. The proof is Claude's own SessionStart
 * for a NEW conversation (`fresh`), and it ends with the first `working`
 * hook. Everything else (`/resume`, a compaction, another process, a pane
 * reattached after an app restart) is "not known to be unused".
 *
 * Memory only.
 */
interface Entry { spawnId: string; sessionId: string }

const unused = new Map<string, Entry>()

/** `agent:session`. A prompt reports its session too, without `fresh`. */
export function noteSessionReported(terminalId: string, spawnId: string, sessionId: string, fresh: boolean): void {
  if (fresh) unused.set(terminalId, { spawnId, sessionId })
  else unused.delete(terminalId)
}

/** A `working` hook: a prompt was sent or a tool ran. */
export function noteSessionTurn(terminalId: string): void {
  unused.delete(terminalId)
}

export function sessionUnused(terminalId: string, spawnId: string | undefined, sessionId: string): boolean {
  const e = unused.get(terminalId)
  return e !== undefined && e.spawnId === spawnId && e.sessionId === sessionId
}

/** Forgets closed panes. */
export function pruneSessionTurns(open: (terminalId: string) => boolean): void {
  for (const id of unused.keys()) if (!open(id)) unused.delete(id)
}

export function clearSessionTurns(): void {
  unused.clear()
}
