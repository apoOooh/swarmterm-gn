import { describe, expect, it, vi } from 'vitest'
import { answerOwnershipDialog, type OwnershipAnswerDeps } from './account-ownership-answer'
import { KEY_DOWN, KEY_ENTER, KEY_UP } from './account-ownership-dialog'
import { automationInputRevision, automationInputSource, noteAutomationInput, useTerminalTypingStore } from '@/store/terminal-typing-store'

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
    "Continuing this conversation in a new account shares its history, including the files that Claude read, with that account. Its organization's admins may be able to read it.",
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
    live: async () => true,
    recipientMatches: async target => target === 'me (Org)',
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
  it.each(['bare', 'full', 'bare then full', 'full then bare', 'wrong login', 'wrong consent', 'wrong org'])(
    'checks wrapped ownership and consent labels against the same profile (%s)', async mode => {
      const { deps, writes } = pane({ consent: true })
      const email = 'personal@example.test'
      const full = email + ' (Personal Org)'
      const owner = mode === 'wrong login' ? 'other@example.test' : mode.startsWith('full') ? full : email
      const share = mode === 'wrong consent' ? 'other@example.test' : mode === 'wrong org' ? email + ' (Other)' : mode.endsWith('full') ? full : email
      const screen = deps.screen
      deps.screen = () => screen()
        .replace('Logged in as  me (Org)', 'Logged in as  ' + owner.replace('@', '@\n  '))
        .replace('Copy to me (Org) and continue', 'Copy to ' + owner + ' and\n  continue')
        .replace('session to me (Org)', 'session to ' + share.replace('example', 'exam\n  ple'))
      deps.recipientMatches = async label => label === email || label === full
      await answerOwnershipDialog(1, 'carried', deps)
      expect(writes).toEqual(mode === 'wrong login' ? [] : mode.startsWith('wrong') ?
        [KEY_DOWN, KEY_DOWN, KEY_ENTER] : [KEY_DOWN, KEY_DOWN, KEY_ENTER, KEY_UP, KEY_ENTER])
    })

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

  it.each(['same', 'long to short', 'short to long', 'hidden', 'wrong login', 'new wording'])(
    'pins the exact consent warning through Go Back, Continue and Enter (%s)', async mode => {
      const { deps, writes } = pane({ consent: true })
      const screen = deps.screen
      const target = 'worker@example.test'
      deps.screen = () => {
        const afterUp = writes.length === 4
        if (afterUp && mode === 'hidden') return '❯ draft'
        const value = screen().replaceAll('me (Org)', mode === 'wrong login' && afterUp ? 'other@example.test' : target)
        const short = mode === 'long to short' ? afterUp : mode === 'short to long' ? !afterUp : true
        return short ? value.split('\n').map(line => line.split(' Its organization')[0]).join('\n')
          .replace('Claude read', mode === 'new wording' ? 'Claude sent' : 'Claude read') : value
      }
      deps.recipientMatches = async label => label === target
      const result = await answerOwnershipDialog(1, 'carried', deps)
      const keys = [KEY_DOWN, KEY_DOWN, KEY_ENTER, KEY_UP, KEY_ENTER]
      expect(writes).toEqual(keys.slice(0, mode === 'same' ? 5 : mode === 'new wording' ? 3 : 4))
      expect(result).toMatchObject(mode === 'same' ? { kind: 'answered', consent: true } :
        { kind: 'stopped', reason: 'dialog-changed' })
    })

  it('is done after the first dialog when no share question follows', async () => {
    const { deps } = pane()
    expect(await answerOwnershipDialog(1, 'carried', deps)).toEqual({ kind: 'answered', keys: 3, consent: false })
  })

  it.each(['copy', 'consent'])('does not report success when the %s dialog remains onscreen', async stuck => {
    const { deps, writes } = pane({ consent: true })
    const screen = deps.screen
    deps.screen = () => writes.length < 3 ? screen() : stuck === 'copy' ? dialog(2) : consentScreen(1)
    expect(await answerOwnershipDialog(1, 'carried', deps)).toMatchObject({
      kind: 'stopped', reason: 'dialog-changed', seen: true
    })
    expect(writes).toEqual([KEY_DOWN, KEY_DOWN, KEY_ENTER, KEY_UP].slice(0, stuck === 'copy' ? 3 : 4))
  })

  it('pins the warning during the final native profile check', async () => {
    const { deps, writes } = pane({ consent: true })
    const screen = deps.screen
    let changed = false
    deps.screen = () => screen().replaceAll('me (Org)', 'worker@example.test')
      .replace(/ Its organization.+/, text => changed ? '' : text)
    deps.recipientMatches = async () => {
      if (writes.length === 4) changed = true
      return true
    }
    expect(await answerOwnershipDialog(1, 'carried', deps)).toMatchObject({ reason: 'dialog-changed' })
    expect(writes).toEqual([KEY_DOWN, KEY_DOWN, KEY_ENTER, KEY_UP])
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
    const first = pane({ typeAt: 2 })
    expect(await answerOwnershipDialog(1, 'carried', first.deps)).toMatchObject({ reason: 'user-key' })
    expect(first.writes).toEqual([])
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

  it('leaves the share question for the user when the session id changes', async () => {
    const { deps, writes } = pane({ consent: true, sessionAt: 5 })
    expect(await answerOwnershipDialog(1, 'carried', deps)).toMatchObject({ reason: 'session-changed' })
    expect(writes).toEqual([KEY_DOWN, KEY_DOWN, KEY_ENTER])
  })

  it('requires confirmation of the login and organization before each answer', async () => {
    for (const failAt of [0, 2, 4]) {
      const { deps, writes } = pane({ consent: true })
      deps.recipientMatches = async () => writes.length !== failAt
      expect(await answerOwnershipDialog(1, 'carried', deps)).toMatchObject({ reason: 'dialog-changed' })
      expect(writes).toHaveLength(failAt)
    }
  })

  it.each(['\x1b[B', '\x1b[200~words\x1b[201~', '日本語'])('stops for broadcast, paste or IME during recipient checks %j', async data => {
    const { deps, writes } = pane()
    deps.inputRev = () => automationInputRevision('target', 0)
    deps.recipientMatches = async () => {
      useTerminalTypingStore.getState().noteInput('target', data)
      return true
    }
    expect(await answerOwnershipDialog(1, 'carried', deps)).toMatchObject({ reason: 'user-key' })
    expect(writes).toEqual([])
  })

  it.each([2, 3, 4])('gives phone input precedence before key %i and records only category and timing', async when => {
    const { deps, writes } = pane({ consent: true })
    deps.inputRev = () => automationInputRevision('phone', 0)
    deps.inputSource = () => automationInputSource('phone')
    deps.live = async () => {
      if (writes.length === when) noteAutomationInput('phone', 'phone-menu')
      return true
    }
    expect(await answerOwnershipDialog(1, 'carried', deps)).toEqual({
      kind: 'stopped', reason: 'user-key', keys: when, seen: true, source: 'phone-menu',
      step: when >= 3 ? 'consent' : 'ownership', elapsedMs: deps.now()
    })
    expect(writes).toEqual([KEY_DOWN, KEY_DOWN, KEY_ENTER, KEY_UP].slice(0, when))
  })

  it('leaves the first dialog untouched if B became C before the first observation', async () => {
    const { deps, writes } = pane()
    const screen = deps.screen
    deps.screen = () => screen().replaceAll('me (Org)', 'other (Other Org)')
    expect(await answerOwnershipDialog(1, 'carried', deps)).toMatchObject({ reason: 'dialog-changed' })
    expect(writes).toEqual([])
  })

  it('waits during startup and never treats a requested resume as proof of the opened session', async () => {
    const unverified = pane()
    unverified.deps.sessionId = () => undefined
    expect(await answerOwnershipDialog(1, 'carried', unverified.deps)).toMatchObject({ reason: 'session-changed' })
    expect(unverified.writes).toEqual([])
    const verified = pane({ dialogAt: 6 })
    verified.deps.sessionId = () => verified.deps.now() < 1600 ? undefined : 'carried'
    expect(await answerOwnershipDialog(1, 'carried', verified.deps)).toMatchObject({ kind: 'answered' })
  })

  it('waits for the new session hook when the dialog draws first, without writing until verified', async () => {
    const { deps, writes } = pane({ consent: true })
    deps.sessionId = () => {
      if (deps.now() >= 2000) return 'carried'
      expect(writes).toEqual([])
      return undefined
    }
    expect(await answerOwnershipDialog(1, 'carried', deps)).toEqual({ kind: 'answered', keys: 5, consent: true })
    expect(writes).toEqual([KEY_DOWN, KEY_DOWN, KEY_ENTER, KEY_UP, KEY_ENTER])
  })

  it('rechecks the same live selection and recipient across resize during every account check', async () => {
    const { deps, writes } = pane({ consent: true })
    const screen = deps.screen
    let narrow = false
    deps.screen = () => narrow ? screen()
      .replaceAll('me (Org)', 'me\n    (Org)')
      .replace('confirm · esc', 'confirm ·\n  esc') : screen()
    deps.live = async () => { narrow = !narrow; return true }
    expect(await answerOwnershipDialog(1, 'carried', deps)).toEqual({ kind: 'answered', keys: 5, consent: true })
    expect(writes).toEqual([KEY_DOWN, KEY_DOWN, KEY_ENTER, KEY_UP, KEY_ENTER])
  })

  it('only rejoins a hard-wrapped organization when both labels and the pinned profile agree', async () => {
    const org = 'VeryLongSingleWordOrganizationName'
    for (const mode of ['same', 'changed', 'space', 'unverified']) {
      const { deps, writes } = pane({ consent: true })
      const original = deps.screen
      deps.screen = () => original().replaceAll('me (Org)', `a@example.test (VeryLongSingleWord\n  OrganizationName)`)
        .replace('session to a@example.test (VeryLongSingleWord\n  OrganizationName)', 'session to a@example.test (VeryLong\nSingleWordOrganizationName)')
        .replace('Copy to a@example.test (VeryLongSingleWord\n', 'Copy to a@example.test (' +
          (mode === 'changed' ? 'OtherSingleWord\n' : mode === 'space' ? 'VeryLongSingleWord ' : 'VeryLongSingleWord\n'))
      deps.recipientMatches = async target => mode !== 'unverified' && target === `a@example.test (${org})`
      await answerOwnershipDialog(1, 'carried', deps)
      expect(writes).toEqual(mode === 'same' ? [KEY_DOWN, KEY_DOWN, KEY_ENTER, KEY_UP, KEY_ENTER] : [])
    }
  })

  it.each(['Started as    other', 'Started as    another account\nNew choice', ''])('rejects a changed owner detail during resize (%s)', async detail => {
    const { deps, writes } = pane()
    const screen = deps.screen
    deps.live = async () => {
      deps.screen = () => screen().replace('Started as    another account', detail)
      return true
    }
    await answerOwnershipDialog(1, 'carried', deps)
    expect(writes).toEqual([])
  })

  it.each(['input', 'replacement', 'another session'])('revokes an early dialog while waiting for proof on %s', async mode => {
    const { deps, writes } = pane({ typeAt: mode === 'input' ? 3 : undefined })
    deps.sessionId = () => deps.now() >= 2000 ? 'carried' : mode === 'another session' && deps.now() >= 1200 ? 'other' : undefined
    if (mode === 'replacement') deps.screen = () => deps.now() === 1200 ? '❯ ' : dialog(0)
    expect(await answerOwnershipDialog(1, 'carried', deps)).toMatchObject({ kind: 'stopped' })
    expect(writes).toEqual([])
  })

  it('refuses another session even when the dialog is already visible or the cursor moved', async () => {
    for (const sessionAt of [2, 4]) {
      const { deps, writes } = pane({ sessionAt, consent: true })
      expect(await answerOwnershipDialog(1, 'carried', deps)).toMatchObject({ reason: 'session-changed' })
      expect(writes).not.toContain(KEY_ENTER)
    }
  })

  it('only watches the requested restart and a live agent', async () => {
    const { deps, writes } = pane({ regenAt: 2 })
    expect(await answerOwnershipDialog(1, 'carried', deps)).toMatchObject({ reason: 'respawned' })
    expect(writes).toEqual([])
    const gone = pane()
    await answerOwnershipDialog(1, 'carried', { ...gone.deps, live: async () => false })
    expect(gone.writes).toEqual([])
  })

  it('rejects intervening input, an unexpected share recipient and a redraw during the liveness check', async () => {
    const typed = pane({ consent: true, typeAt: 5 })
    expect(await answerOwnershipDialog(1, 'carried', typed.deps)).toMatchObject({ reason: 'user-key' })
    expect(typed.writes).toEqual([KEY_DOWN, KEY_DOWN, KEY_ENTER])
    const other = pane({ consent: true })
    await answerOwnershipDialog(1, 'carried', { ...other.deps, screen: () => other.deps.screen().replace('session to me', 'session to B') })
    expect(other.writes).toEqual([KEY_DOWN, KEY_DOWN, KEY_ENTER])
    const stale = pane()
    let redraw = false
    await answerOwnershipDialog(1, 'carried', {
      ...stale.deps, screen: () => redraw ? '❯ draft' : stale.deps.screen(),
      live: async () => { redraw = true; return true }
    })
    expect(stale.writes).toEqual([])
  })

  it('gives up quietly when the dialog never shows', async () => {
    const { deps, writes } = pane({ showDialog: false })
    expect(await answerOwnershipDialog(1, 'carried', deps)).toEqual({ kind: 'not-shown' })
    expect(writes).toEqual([])
  })
})
