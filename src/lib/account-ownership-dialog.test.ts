import { Terminal } from '@xterm/headless'
import { describe, expect, it } from 'vitest'
import { readRemoteScreen } from './terminal-screen'
import { KEY_DOWN, KEY_ENTER, KEY_UP, ownershipKey, readOwnershipDialog, readShareConsent, shareConsentKey } from './account-ownership-dialog'

// As Claude Code 2.1.341 drew it after a switch (account names replaced).
const screen = (cursor: number, copy = ['Copy to work@example.test (Example Org) and', 'continue']) =>
  [
    '▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔',
    '  This session belongs to another account',
    '',
    '  Started as    another account',
    '  Logged in as  work@example.test (Example Org)',
    '',
    `  ${cursor === 0 ? '❯' : ' '} Exit Claude Code`,
    `  ${cursor === 1 ? '❯' : ' '} Change login`,
    `  ${cursor === 2 ? '❯' : ' '} ${copy[0]}`,
    ...copy.slice(1).map((r) => `    ${r}`),
    '',
    '  enter to confirm · esc to exit'
  ].join('\n')

describe('readOwnershipDialog', () => {
  it('finds the cursor on each option, with a wrapped "Copy to" label', () => {
    for (const selected of [0, 1, 2]) {
      expect(readOwnershipDialog(screen(selected))).toEqual({ selected, target: 'work@example.test (Example Org)' })
    }
  })

  it('checks both wrapped names in a split pane, even when they wrap at different words', () => {
    const narrow = screen(0, ['Copy to work@example.test (Example', 'Org) and continue'])
      .replace('Logged in as  work@example.test (Example Org)', 'Logged in as  work@example.test\n                (Example Org)')
    expect(readOwnershipDialog(narrow)).toEqual({ selected: 0, target: 'work@example.test (Example Org)' })
    expect(readOwnershipDialog(narrow.replace('(Example Org)', '(Other Org)'))).toBeNull()
    expect(readOwnershipDialog(narrow.replace('(Example Org)', '(Example Org)\n  Another option'))).toBeNull()
    expect(readOwnershipDialog(narrow.replace('  (Example Org)', '❯ (Example Org)'))).toBeNull()
  })

  it('only takes the one-time copy in the four-option organization dialog', () => {
    const org = screen(2)
      .replace('another account', 'another\n  organization')
      .replace('Started as    another account', 'Started as    work@example.test')
      .replace('    continue', "    continue\n    Continue, and don't ask again for\n    work@example.test → work@example.test\n    (Example Org)")
    const copy = readOwnershipDialog(org)
    expect(copy).toMatchObject({ selected: 2, target: 'work@example.test (Example Org)' })
    expect(ownershipKey(copy!)).toBe(KEY_ENTER)
    const persistent = org.replace('❯ Copy', '  Copy').replace('  Continue,', '❯ Continue,')
    expect(ownershipKey(readOwnershipDialog(persistent)!)).toBeNull()
    expect(readOwnershipDialog(org.replace('Started as    work@', 'Started as    other@'))).toBeNull()
    expect(readOwnershipDialog(org.replace('work@example.test →', 'other@example.test →'))).toBeNull()
    expect(readOwnershipDialog(org.replace('→ work@', '→ other@'))).toBeNull()
    expect(readOwnershipDialog(org.replace("don't ask", "always ask"))).toBeNull()
    expect(readOwnershipDialog(org.replace('another\n  organization', 'another account'))).toBeNull()
  })

  it('answers null for anything else', () => {
    expect(readOwnershipDialog('just a prompt\n❯ ')).toBeNull()
    expect(readOwnershipDialog(screen(0).replace('Change login', 'Log out'))).toBeNull()
    expect(readOwnershipDialog(screen(0).replace('Exit Claude Code', '1. Exit Claude Code'))).toBeNull()
    expect(readOwnershipDialog(screen(0).replace('enter to confirm · esc to exit', ''))).toBeNull()
    expect(readOwnershipDialog(screen(0).replace('❯ Exit', '  Exit'))).toBeNull()
    expect(readOwnershipDialog(screen(2, ['Copy to me (Org) and continue']))).toBeNull()
    expect(readOwnershipDialog(screen(2) + '\n❯ draft')).toBeNull()
    expect(readOwnershipDialog(screen(2).replace('esc to exit', 'esc to cancel'))).toBeNull()
  })
})

describe('ownershipKey', () => {
  it('moves down to "Copy to … and continue" and confirms it there', () => {
    expect(ownershipKey({ selected: 0 })).toBe(KEY_DOWN)
    expect(ownershipKey({ selected: 1 })).toBe(KEY_DOWN)
    expect(ownershipKey({ selected: 2 })).toBe(KEY_ENTER)
  })
})

// As Claude Code 2.1.341 drew it after "Copy to … and continue" (names replaced).
const consent = (cursor: number) =>
  [
    '▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔',
    '  Copy this session to work@example.test (Example',
    '  Org)?',
    '  Continuing this conversation in a new account shares its',
    '  history, including the files that Claude read, with that',
    "  account. Its organization's admins may be able to read it.",
    `  ${cursor === 0 ? '❯' : ' '} Continue`,
    `  ${cursor === 1 ? '❯' : ' '} Go Back`,
    '  enter to confirm · esc to cancel'
  ].join('\n')

// A TUI wraps at spaces, hard-breaking a word longer than its text column.
function wrap(row: string, width: number): string {
  const lines: string[] = []
  while (row.length > width) {
    const space = row.lastIndexOf(' ', width)
    const cut = space > 0 ? space : width
    lines.push(row.slice(0, cut))
    row = row.slice(cut).trimStart()
  }
  return [...lines, row].join('\r\n  ')
}

it.each([true, false])('recognizes a verified login and warning across widths with organization %s', withOrg => {
  const email = 'worker@example.test'
  const target = withOrg ? `${email} (${email}'s Organization)` : email
  const warning = consent(0).split('\n').slice(3, 6).map(r => r.trim()).join(' ')
  for (let width = 20; width <= 140; width++) {
    const render = (rows: string[]) => rows.map(row => '  ' + wrap(row, width - 2)).join('\r\n\r\n')
    const owner = render([
      'This session belongs to another account', 'Started as    another account', 'Logged in as  ' + target,
      '❯ Exit Claude Code', '  Change login', '  Copy to ' + target + ' and continue', 'enter to confirm · esc to exit'
    ])
    const share = render(['Copy this session to ' + target + '?', warning, 'Continue', '> Go Back', 'enter to confirm · esc to cancel'])
    expect(readOwnershipDialog(owner), 'copy at ' + width).toEqual({ selected: 0, target })
    expect(readShareConsent(share), 'consent at ' + width).toEqual({ selected: 1, target })
    expect(readOwnershipDialog(owner.replace('worker', 'other'))).toBeNull()
    expect(readShareConsent(share.replace('files', 'notes'))).toBeNull()
    expect(readShareConsent(share + '\r\n❯ draft')).toBeNull()
  }
})

const accountWarning = 'Continuing this conversation in a new account shares its history, including the files that Claude read, with that account.'
const adminWarning = accountWarning + " Its organization's admins may be able to read it."

it.each([accountWarning, adminWarning])('reads both exact warnings with word and hard wraps at widths 20–140 (%s)', warning => {
  const target = 'worker@example.test'
  for (let width = 20; width <= 140; width++) {
    for (const fold of [wrap, (s: string, n: number) => s.match(new RegExp('.{1,' + n + '}', 'gu'))!.join('\r\n')]) {
      const render = (rows: string[]) => rows.map(row => fold(row, width)).join('\r\n\r\n')
      const owner = render(['This session belongs to another account', 'Started as    another account',
        'Logged in as  ' + target, 'Exit Claude Code', 'Change login', '❯ Copy to ' + target + ' and continue',
        'enter to confirm · esc to exit'])
      expect(readOwnershipDialog(owner), 'copy at ' + width).toEqual({ selected: 2, target })
      const share = (message: string) => render(['Copy this session to ' + target + '?', message,
        'Continue', '❯ Go Back', 'enter to confirm · esc to cancel'])
      expect(readShareConsent(share(warning), target), 'consent at ' + width).toMatchObject({ selected: 1, target })
      expect(readShareConsent(share(warning.replace('read,', 'sent,')), target)).toBeNull()
      expect(readShareConsent(share(warning) + '\n❯ draft', target)).toBeNull()
    }
  }
})

it('requires a bare login and the complete sharing text for the shorter warning', () => {
  const screen = (label: string, warning: string) => ['Copy this session to ' + label + '?', warning,
    'Continue', '❯ Go Back', 'enter to confirm · esc to cancel'].join('\n')
  const email = 'worker@example.test'
  expect(readShareConsent(screen(email, accountWarning))).toMatchObject({ target: email, selected: 1 })
  for (const label of [email + ' (Org)', 'worker', 'work er@example.test', 'a@b@c', email + '\nOther option']) {
    expect(readShareConsent(screen(label, accountWarning))).toBeNull()
  }
  for (const warning of [accountWarning + ' Its', accountWarning + ' More', accountWarning.replace('Claude', 'Clau de'),
    accountWarning.replace('Claude', 'Clau \nde'),
    accountWarning.replace('that account', 'that  account'), adminWarning.replace('admins', 'others')]) {
    expect(readShareConsent(screen(email, warning))).toBeNull()
  }
  expect(readShareConsent(screen('worker@ \nexample.test', accountWarning), email)).toBeNull()
})

it('reads only the live xterm cells after cursor movement, styling and screen clear', async () => {
  const term = new Terminal({ allowProposedApi: true, cols: 72, rows: 24 })
  const draw = async (frame: string) => {
    const data = '\x1b[2J\x1b[H\x1b[1m' + frame.replaceAll('\n', '\r\n') + '\x1b[0m\x1b[H'
    await new Promise<void>(resolve => term.write(data, resolve))
    return readRemoteScreen(term).rows.join('\n')
  }
  try {
    expect(readOwnershipDialog(await draw(screen(2)))).toEqual({ selected: 2, target: 'work@example.test (Example Org)' })
    expect(readShareConsent(await draw(consent(1)))).toEqual({ selected: 1, target: 'work@example.test (Example Org)' })
    const pad = (s: string) => s.replace(/(account|Code|login|Continue|Go Back|continue|read it\.)$/gm, '$1  ')
    expect(readOwnershipDialog(await draw(pad(screen(2))))?.selected).toBe(2)
    expect(readShareConsent(await draw(pad(consent(1))))?.selected).toBe(1)
    expect(readShareConsent(await draw('❯ draft'))).toBeNull()
  } finally { term.dispose() }
})

describe('readShareConsent', () => {
  it('requires an exact personal organization when the repeated email wraps at different columns', () => {
    const email = 'long.login.for.the.account@example.test'
    const target = `${email} (${email}'s Organization)`
    const owner = screen(0, [
      `Copy to ${email}`, "(long.login.for.the.account@exam", "ple.test's Organization) and continue"
    ]).replace('work@example.test (Example Org)', `${email}\n   (${email}'s\n   Organization)`)
    const share = consent(1).replace('work@example.test (Example\n  Org)', `${email}\n  (long.login.for.the.account@\n  example.test's Organization)`)
    expect(readOwnershipDialog(owner)).toEqual({ selected: 0, target })
    expect(readShareConsent(share)).toEqual({ selected: 1, target })
    expect(readOwnershipDialog(owner.replace('Copy to long.', 'Copy to other.'))).toBeNull()
    expect(readOwnershipDialog(owner.replace('(long.login', '(other.login'))).toBeNull()
    expect(readShareConsent(share.replace('(long.login', '(other.login'))?.target).not.toBe(target)
  })

  it('reassembles only line breaks in a long email, with the same exact organization', () => {
    const owner = screen(0, ['Copy to work@exam', 'ple.test (Example Org) and continue'])
      .replace('Logged in as  work@', 'Logged in as  work\n       @')
    const share = consent(1).replace('work@example.', 'work@example.\n  ')
    const target = 'work@example.test (Example Org)'
    expect(readOwnershipDialog(owner)).toEqual({ selected: 0, target })
    expect(readShareConsent(share)).toEqual({ selected: 1, target })
    expect(readOwnershipDialog(owner.replace('work\n', 'other\n'))).toBeNull()
    expect(readOwnershipDialog(owner.replace('work\n', 'work '))).toBeNull()
    expect(readOwnershipDialog(owner.replace('ple.test', 'Xple.test'))).toBeNull()
  })

  it('finds the cursor and moves up to Continue', () => {
    expect(readShareConsent(consent(1))).toEqual({ selected: 1, target: 'work@example.test (Example Org)' })
    expect(shareConsentKey({ selected: 1 })).toBe(KEY_UP)
    expect(readShareConsent(consent(0))).toEqual({ selected: 0, target: 'work@example.test (Example Org)' })
    expect(shareConsentKey({ selected: 0 })).toBe(KEY_ENTER)
  })

  it('answers null for anything else', () => {
    expect(readShareConsent(consent(1).replace('Go Back', 'Cancel'))).toBeNull()
    expect(readShareConsent(consent(1).replace('shares its', 'moves its'))).toBeNull()
    expect(readShareConsent(consent(1).replace('enter to confirm · esc to cancel', ''))).toBeNull()
    expect(readShareConsent(consent(1).replace('Go Back', 'Go Back\nOther option'))).toBeNull()
    expect(readShareConsent(consent(0).replace('Continue\n', 'Continue\nOther option\n'))).toBeNull()
    expect(readShareConsent(consent(0) + '\n❯ draft')).toBeNull()
  })
})
