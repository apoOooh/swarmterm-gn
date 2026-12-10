import { describe, expect, it, vi } from 'vitest'
import { answerOwnershipDialog, type OwnershipAnswerDeps } from './account-ownership-answer'
import { KEY_DOWN, KEY_ENTER } from './account-ownership-dialog'

const dialog = (cursor: number) =>
  [
    'This session belongs to another account',
    'Started as    another account',
    'Logged in as  me (Org)',
    `${cursor === 0 ? '❯ ' : '  '}Exit Claude Code`,
    `${cursor === 1 ? '❯ ' : '  '}Change login`,
    `${cursor === 2 ? '❯ ' : '  '}Copy to me (Org) and continue`,
    'enter to confirm · esc to exit'
  ].join('\n')

/** A fake pane: generation 1 until `respawnAt` polls, then 2; the dialog's
 *  cursor moves down on every KEY_DOWN written. */
function pane(opts: { respawnAt?: number; showDialog?: boolean; dialogAt?: number; typeAt?: number; regenAt?: number } = {}) {
  let t = 0
  let polls = 0
  let cursor = 0
  const writes: string[] = []
  const deps: OwnershipAnswerDeps = {
    now: () => t,
    sleep: async (ms) => {
      t += ms
      polls++
    },
    generation: () => (opts.regenAt !== undefined && polls >= opts.regenAt ? 3 : polls >= (opts.respawnAt ?? 2) ? 2 : 1),
    spawnId: () => 'spawn-2',
    inputRev: () => (opts.typeAt !== undefined && polls >= opts.typeAt ? 8 : 7),
    screen: () => (opts.showDialog === false || polls < (opts.dialogAt ?? 0) ? '❯ ' : dialog(cursor)),
    write: vi.fn(async (_s: string, data: string) => {
      writes.push(data)
      if (data === KEY_DOWN) cursor++
    })
  }
  return { deps, writes }
}

describe('answerOwnershipDialog', () => {
  it('waits for the new generation, moves to "Copy to … and continue" and confirms once', async () => {
    const { deps, writes } = pane()
    expect(await answerOwnershipDialog(1, deps)).toMatchObject({ kind: 'answered' })
    expect(writes).toEqual([KEY_DOWN, KEY_DOWN, KEY_ENTER])
    expect(deps.write).toHaveBeenCalledWith('spawn-2', KEY_ENTER)
  })

  it('never answers in the old generation', async () => {
    const { deps, writes } = pane({ respawnAt: 1_000_000 })
    expect(await answerOwnershipDialog(1, deps)).toEqual({ kind: 'not-shown' })
    expect(writes).toEqual([])
  })

  it('waits for a dialog that only comes with the first message, typed by the user', async () => {
    const { deps, writes } = pane({ dialogAt: 50, typeAt: 10 })
    expect(await answerOwnershipDialog(1, deps)).toMatchObject({ kind: 'answered' })
    expect(writes).toEqual([KEY_DOWN, KEY_DOWN, KEY_ENTER])
  })

  it('stops when the user presses a key in the open dialog or the pane respawns again', async () => {
    const typed = pane({ typeAt: 3 })
    expect(await answerOwnershipDialog(1, typed.deps)).toMatchObject({ kind: 'stopped', reason: 'user-key' })
    expect(typed.writes).not.toContain(KEY_ENTER)
    const regen = pane({ regenAt: 3 })
    expect(await answerOwnershipDialog(1, regen.deps)).toMatchObject({ kind: 'stopped', reason: 'respawned' })
    expect(regen.writes).not.toContain(KEY_ENTER)
  })

  it('gives up quietly when the dialog never shows', async () => {
    const { deps, writes } = pane({ showDialog: false })
    expect(await answerOwnershipDialog(1, deps)).toEqual({ kind: 'not-shown' })
    expect(writes).toEqual([])
  })
})
