import { KEY_ENTER, ownershipKey, readOwnershipDialog } from '@/lib/account-ownership-dialog'

/**
 * Answers Claude Code's "This session belongs to another account" dialog
 * once, after a subscription switch (see account-ownership-dialog.ts).
 *
 * Only in the generation the switch started: it waits for the pane to leave
 * `fromGeneration`, pins the first new generation and its spawn id (every key
 * goes through `write_terminal_checked`, so a later respawn never gets one),
 * and stops for good as soon as the user types in the pane, the generation
 * changes again, the screen shows anything but the exact dialog, or the
 * time is up. One Enter at most.
 */
export interface OwnershipAnswerDeps {
  generation: () => number | undefined
  spawnId: () => string | undefined
  /** Moves on every real keystroke in the pane (not on xterm's replies). */
  inputRev: () => number | undefined
  screen: () => string
  write: (spawnId: string, data: string) => Promise<void>
  sleep: (ms: number) => Promise<void>
  now: () => number
}

export type OwnershipAnswer = 'answered' | 'not-shown' | 'stopped'

export const OWNERSHIP_WATCH_MS = 45_000
const POLL_MS = 250
const MAX_KEYS = 4

export async function answerOwnershipDialog(fromGeneration: number | undefined, deps: OwnershipAnswerDeps): Promise<OwnershipAnswer> {
  const start = deps.now()
  let pinned: { generation: number; rev: number | undefined; spawnId: string } | undefined
  let keys = 0
  while (deps.now() - start < OWNERSHIP_WATCH_MS) {
    const generation = deps.generation()
    if (generation === undefined) return 'stopped'
    if (generation !== fromGeneration) {
      if (pinned === undefined) {
        const spawnId = deps.spawnId()
        if (spawnId !== undefined) pinned = { generation, rev: deps.inputRev(), spawnId }
      } else if (generation !== pinned.generation) {
        return 'stopped'
      }
    }
    if (pinned !== undefined) {
      if (deps.inputRev() !== pinned.rev) return 'stopped'
      const dialog = readOwnershipDialog(deps.screen())
      if (dialog !== null) {
        const key = ownershipKey(dialog)
        if (key === null || keys >= MAX_KEYS) return 'stopped'
        try {
          await deps.write(pinned.spawnId, key)
        } catch {
          return 'stopped'
        }
        keys++
        if (key === KEY_ENTER) return 'answered'
      }
    }
    await deps.sleep(POLL_MS)
  }
  return 'not-shown'
}
