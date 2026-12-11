import { describe, expect, it, vi } from 'vitest'
import { answerOwnershipDialog, type OwnershipAnswerDeps } from './account-ownership-answer'
import { KEY_DOWN, KEY_ENTER, KEY_UP } from './account-ownership-dialog'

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

const consentScreen = (cursor: number) =>
  [
    'Copy this session to me (Org)?',
    'Continuing this conversation in a new account shares its history',
    `${cursor === 0 ? '❯ ' : '  '}Continue`,
    `${cursor === 1 ? '❯ ' : '  '}Go Back`,
    'enter to confirm · esc to cancel'
  ].join('\n')

/** A fake pane: generation 1 until `respawnAt` polls, then 2; the dialog's
 *  cursor moves down on every KEY_DOWN written. */
function pane(opts: { respawnAt?: number; showDialog?: boolean; dialogAt?: number; typeAt?: number; regenAt?: number; consent?: boolean; sessionAt?: number; busy?: [number, number] } = {}) {
  let t = 0
  let polls = 0
  let cursor = 0
  let phase: 'owner' | 'consent' | 'done' = 'owner'
  let consentCursor = 1
  const writes: string[] = []
  const deps: OwnershipAnswerDeps = {
    now: () => t,
    sleep: async (ms) => {
      t += ms
      polls++
    },
    generation: () => (opts.regenAt !== undefined && polls >= opts.regenAt ? 3 : polls >= (opts.respawnAt ?? 2) ? 2 : 1),
    spawnId: () => 'spawn-2',
    sessionId: () => (opts.sessionAt !== undefined && polls >= opts.sessionAt ? 'other' : 'carried'),
    busy: () => opts.busy !== undefined && polls >= opts.busy[0] && polls < opts.busy[1],
    inputRev: () => (opts.typeAt !== undefined && polls >= opts.typeAt ? 8 : 7),
    screen: () =>
      opts.showDialog === false || polls < (opts.dialogAt ?? 0) || phase === 'done'
        ? '❯ '
        : phase === 'consent'
          ? consentScreen(consentCursor)
          : dialog(cursor),
    write: vi.fn(async (_s: string, data: string) => {
      writes.push(data)
      if (phase === 'owner' && data === KEY_DOWN) cursor++
      else if (phase === 'owner' && data === KEY_ENTER) phase = opts.consent ? 'consent' : 'done'
      else if (phase === 'consent' && data === KEY_UP) consentCursor--
      else if (phase === 'consent' && data === KEY_ENTER) phase = 'done'
    })
  }
  return { deps, writes }
}

describe('answerOwnershipDialog', () => {
  it('waits for the new generation, moves to "Copy to … and continue" and confirms once', async () => {
    const { deps, writes } = pane()
    expect(await answerOwnershipDialog(1, 'carried', deps)).toMatchObject({ kind: 'answered' })
    expect(writes).toEqual([KEY_DOWN, KEY_DOWN, KEY_ENTER])
    expect(deps.write).toHaveBeenCalledWith('spawn-2', KEY_ENTER)
  })

  it('also confirms the share question that another organization brings', async () => {
    const { deps, writes } = pane({ consent: true })
    expect(await answerOwnershipDialog(1, 'carried', deps)).toEqual({ kind: 'answered', keys: 5, consent: true })
    expect(writes).toEqual([KEY_DOWN, KEY_DOWN, KEY_ENTER, KEY_UP, KEY_ENTER])
  })

  it('is done after the first dialog when no share question follows', async () => {
    const { deps } = pane()
    expect(await answerOwnershipDialog(1, 'carried', deps)).toEqual({ kind: 'answered', keys: 3, consent: false })
  })

  it('never answers in the old generation', async () => {
    const { deps, writes } = pane({ respawnAt: 1_000_000 })
    expect(await answerOwnershipDialog(1, 'carried', deps)).toEqual({ kind: 'not-shown' })
    expect(writes).toEqual([])
  })

  it('waits for a dialog that only comes with the first message, typed by the user', async () => {
    const { deps, writes } = pane({ dialogAt: 50, typeAt: 10 })
    expect(await answerOwnershipDialog(1, 'carried', deps)).toMatchObject({ kind: 'answered' })
    expect(writes).toEqual([KEY_DOWN, KEY_DOWN, KEY_ENTER])
  })

  it('stops when the user presses a key in the open dialog or the pane respawns again', async () => {
    const typed = pane({ typeAt: 3 })
    expect(await answerOwnershipDialog(1, 'carried', typed.deps)).toMatchObject({ kind: 'stopped', reason: 'user-key' })
    expect(typed.writes).not.toContain(KEY_ENTER)
    const regen = pane({ regenAt: 3 })
    expect(await answerOwnershipDialog(1, 'carried', regen.deps)).toMatchObject({ kind: 'stopped', reason: 'respawned' })
    expect(regen.writes).not.toContain(KEY_ENTER)
  })

  it('ends the watch with the first finished turn: a later dialog is not about the carried session',async () => {
    const { deps, writes } = pane({ busy: [5, 10], dialogAt: 20 })
    expect(await answerOwnershipDialog(1, 'carried', deps)).toMatchObject({ kind: 'stopped', reason: 'turn-ended' })
    expect(writes).toEqual([])
  })

  it('stops when the pane moves to another session before any answer (/resume)', async () => {
    const { deps, writes } = pane({ sessionAt: 5, dialogAt: 10 })
    expect(await answerOwnershipDialog(1, 'carried', deps)).toMatchObject({ kind: 'stopped', reason: 'session-changed' })
    expect(writes).toEqual([])
  })

  it('keeps answering the share question although the copy made a new session id', async () => {
    const { deps } = pane({ consent: true, sessionAt: 4 })
    expect(await answerOwnershipDialog(1, 'carried', deps)).toEqual({ kind: 'answered', keys: 5, consent: true })
  })

  it('gives up quietly when the dialog never shows', async () => {
    const { deps, writes } = pane({ showDialog: false })
    expect(await answerOwnershipDialog(1, 'carried', deps)).toEqual({ kind: 'not-shown' })
    expect(writes).toEqual([])
  })
})
