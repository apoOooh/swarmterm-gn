import { describe, expect, it } from 'vitest'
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
    expect(readOwnershipDialog(screen(0))).toEqual({ selected: 0 })
    expect(readOwnershipDialog(screen(1))).toEqual({ selected: 1 })
    expect(readOwnershipDialog(screen(2))).toEqual({ selected: 2 })
    expect(readOwnershipDialog(screen(2, ['Copy to me (Org) and continue']))).toEqual({ selected: 2 })
  })

  it('answers null for anything else', () => {
    expect(readOwnershipDialog('just a prompt\n❯ ')).toBeNull()
    expect(readOwnershipDialog(screen(0).replace('Change login', 'Log out'))).toBeNull()
    expect(readOwnershipDialog(screen(0).replace('Exit Claude Code', '1. Exit Claude Code'))).toBeNull()
    expect(readOwnershipDialog(screen(0).replace('enter to confirm · esc to exit', ''))).toBeNull()
    expect(readOwnershipDialog(screen(0).replace('❯ Exit', '  Exit'))).toBeNull()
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

describe('readShareConsent', () => {
  it('finds the cursor and moves up to Continue', () => {
    expect(readShareConsent(consent(1))).toEqual({ selected: 1 })
    expect(shareConsentKey({ selected: 1 })).toBe(KEY_UP)
    expect(readShareConsent(consent(0))).toEqual({ selected: 0 })
    expect(shareConsentKey({ selected: 0 })).toBe(KEY_ENTER)
  })

  it('answers null for anything else', () => {
    expect(readShareConsent(consent(1).replace('Go Back', 'Cancel'))).toBeNull()
    expect(readShareConsent(consent(1).replace('shares its', 'moves its'))).toBeNull()
    expect(readShareConsent(consent(1).replace('enter to confirm · esc to cancel', ''))).toBeNull()
  })
})
