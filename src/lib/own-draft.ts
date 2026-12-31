/**
 * Text that Swarmterm itself left unsent in a pane's message field: a pool
 * notice whose Enter was withheld. It is not the user's draft, so it must not
 * hold the very account switch it announces. Valid until the first input or
 * a new process. Memory only.
 */
interface OwnDraft { spawnId: string; revision: number; body: string }

const drafts = new Map<string, OwnDraft>()

export function noteOwnDraft(terminalId: string, draft: OwnDraft): void {
  drafts.set(terminalId, draft)
}

export function ownDraft(terminalId: string, spawnId: string | undefined, revision: number): string | undefined {
  const d = drafts.get(terminalId)
  if (d === undefined) return undefined
  if (d.spawnId === spawnId && d.revision === revision) return d.body
  drafts.delete(terminalId)
  return undefined
}
