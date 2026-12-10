import { KEY_ENTER, ownershipKey, readOwnershipDialog } from '@/lib/account-ownership-dialog'

/**
 * Answers Claude Code's "This session belongs to another account" dialog
 * once, after a subscription switch (see account-ownership-dialog.ts).
 *
 * The CLI shows it at start or only when the first message is sent in the
 * carried session, so the watch spans the generation the switch started
 * (up to `OWNERSHIP_WATCH_MS`), not a few seconds. It waits for the pane to
 * leave `fromGeneration`, pins the first new generation and its spawn id
 * (every key goes through `write_terminal_checked`, so a later respawn never
 * gets one), and stops for good when the generation changes again, the
 * dialog shows anything but the exact three options, or the user presses a
 * key WHILE the dialog is open (they answer it themselves). Typing before the
 * dialog — the message that brings it up — does not count. One Enter at most.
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

export const OWNERSHIP_WATCH_MS = 60 * 60_000
const POLL_MS = 400
const MAX_KEYS = 4

export async function answerOwnershipDialog(fromGeneration: number | undefined, deps: OwnershipAnswerDeps): Promise<OwnershipAnswer> {
  const start = deps.now()
  let pinned: { generation: number; spawnId: string } | undefined
  // Keystroke count when the dialog was first seen; set once.
  let shownRev: number | undefined
  let keys = 0
  while (deps.now() - start < OWNERSHIP_WATCH_MS) {
    const generation = deps.generation()
    if (generation === undefined) return 'stopped'
    if (generation !== fromGeneration) {
      if (pinned === undefined) {
        const spawnId = deps.spawnId()
        if (spawnId !== undefined) pinned = { generation, spawnId }
      } else if (generation !== pinned.generation) {
        return 'stopped'
      }
    }
    if (pinned !== undefined) {
      const dialog = readOwnershipDialog(deps.screen())
      if (dialog !== null) {
        if (shownRev === undefined) shownRev = deps.inputRev()
        else if (deps.inputRev() !== shownRev) return 'stopped'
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
