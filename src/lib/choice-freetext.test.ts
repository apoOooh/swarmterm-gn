import { describe, expect, it } from 'vitest'
import { choiceFreeTextActive, choiceFreeTextFilled, remoteChoiceScreen } from './choice-freetext'

const dialog = (selected: number) =>
  [
    '────────────────────────────',
    ' ☐ Auth',
    '',
    'Which approach?',
    '',
    `${selected === 1 ? '❯' : ' '} 1. JWT`,
    '     Stateless tokens',
    `${selected === 2 ? '❯' : ' '} 2. Session`,
    `${selected === 3 ? '❯' : ' '} 3. Type something.`,
    '────────────────────────────',
    '  4. Chat about this',
    '',
    'Enter to select · ↑/↓ to navigate · Esc to cancel'
  ]

describe('choiceFreeTextActive', () => {
  it('is true when the empty free-text row is selected', () => {
    expect(choiceFreeTextActive(dialog(3))).toBe(true)
  })

  it('is false when an ordinary option is selected', () => {
    expect(choiceFreeTextActive(dialog(1))).toBe(false)
    expect(choiceFreeTextActive(dialog(2))).toBe(false)
  })

  it('is false on a permission prompt, whatever is selected', () => {
    const rows = [
      'Bash command',
      'Do you want to proceed?',
      '❯ 1. Type something odd',
      '  2. No',
      'Enter to select · Esc to cancel'
    ]
    expect(choiceFreeTextActive(rows)).toBe(false)
  })

  it('is false on approval phrasing such as "Would you like to proceed?"', () => {
    expect(choiceFreeTextActive(['Would you like to proceed?', ...dialog(3)])).toBe(false)
    expect(choiceFreeTextActive(['Do you want to make this edit?', ...dialog(3)])).toBe(false)
  })

  it('is false without the select footer', () => {
    expect(choiceFreeTextActive(dialog(3).slice(0, -1))).toBe(false)
  })

  it('is false when the field already holds text (no guessing)', () => {
    const rows = dialog(3).map((r) => r.replace('Type something.', 'my answer'))
    expect(choiceFreeTextActive(rows)).toBe(false)
  })

  it('is false for an ambiguous screen with two highlighted rows', () => {
    const rows = [...dialog(3), '❯ 1. Old']
    expect(choiceFreeTextActive(rows)).toBe(false)
  })

  describe('with the hook-reported dialog shape (SWA-107)', () => {
    const one = [{ options: 2, multiSelect: false }]
    const filled = (text: string) => dialog(3).map((r) => r.replace('Type something.', text))

    it('accepts the free-text row by number, filled or empty', () => {
      expect(choiceFreeTextActive(dialog(3), one)).toBe(true)
      expect(choiceFreeTextActive(filled('erstes diktat'), one)).toBe(true)
    })

    it('accepts a long answer that wraps over several rows', () => {
      const rows = filled('erstes diktat ' + 'lang '.repeat(40))
      const i = rows.findIndex((r) => r.startsWith('❯ 3.'))
      rows.splice(i + 1, 0, '     lang lang lang lang lang lang')
      expect(choiceFreeTextActive(rows, one)).toBe(true)
    })

    it('refuses an ordinary option, also one whose label looks like free text', () => {
      expect(choiceFreeTextActive(dialog(1), one)).toBe(false)
      expect(choiceFreeTextActive(dialog(2).map((r) => r.replace('2. Session', '2. Type something')), one)).toBe(false)
    })

    it('refuses "Chat about this" and numbers past the free-text row', () => {
      const rows = dialog(3).map((r) => r.replace('❯ 3.', '  3.').replace('  4. Chat', '❯ 4. Chat'))
      expect(choiceFreeTextActive(rows, one)).toBe(false)
    })

    it('refuses a number that is an ordinary option of another question', () => {
      expect(choiceFreeTextActive(dialog(3), [...one, { options: 3, multiSelect: false }])).toBe(false)
      expect(choiceFreeTextActive(dialog(3), [...one, { options: 2, multiSelect: false }])).toBe(true)
    })

    it('refuses another tab Chat-about-this row when option counts differ (review)', () => {
      const rows = dialog(3).map((r) => r.replace('❯ 3.', '  3.').replace('  4. Chat', '❯ 4. Chat'))
      expect(choiceFreeTextActive(rows, [...one, { options: 3, multiSelect: false }])).toBe(false)
    })

    it('ignores approval phrasing inside the users own answer (review)', () => {
      expect(choiceFreeTextActive(filled('would you like to keep the cache'), one)).toBe(true)
      expect(choiceFreeTextActive(['Would you like to proceed?', ...filled('x')], one)).toBe(false)
    })

    it('keeps the footer veto of a permission prompt without a separator (review 2)', () => {
      const rows = ['Bash command', '  1. Yes', '  2. No', '❯ 3. No, and tell Claude what to do differently', 'Enter to select · Esc to cancel · Tab to amend · ctrl+e to explain']
      expect(choiceFreeTextActive(rows, one)).toBe(false)
    })

    it('accepts a highlight indented by up to two blanks (review 2)', () => {
      expect(choiceFreeTextActive(dialog(3).map((r) => r.replace('❯ 3.', ' ❯ 3.')), one)).toBe(true)
    })

    it('does not count an indented "> 2." continuation row as a highlight (review)', () => {
      const rows = filled('see')
      const i = rows.findIndex((r) => r.startsWith('❯ 3.'))
      rows.splice(i + 1, 0, '     > 2. item')
      expect(choiceFreeTextActive(rows, one)).toBe(true)
    })

    it('refuses multi-select dialogs', () => {
      expect(choiceFreeTextActive(dialog(3), [{ options: 2, multiSelect: true }])).toBe(false)
    })

    it('keeps the permission veto, footer and single-highlight checks', () => {
      expect(choiceFreeTextActive(['Do you want to proceed?', ...dialog(3)], one)).toBe(false)
      expect(choiceFreeTextActive(dialog(3).slice(0, -1), one)).toBe(false)
      expect(choiceFreeTextActive([...dialog(3), '❯ 1. Old'], one)).toBe(false)
    })

    it('falls back to the empty-field rule without a shape', () => {
      expect(choiceFreeTextActive(filled('x'), [])).toBe(false)
      expect(choiceFreeTextActive(filled('x'))).toBe(false)
    })
  })

  describe('choiceFreeTextFilled', () => {
    it('is false for the placeholder and true once the row holds text', () => {
      expect(choiceFreeTextFilled(dialog(3))).toBe(false)
      expect(choiceFreeTextFilled(dialog(3).map((r) => r.replace('Type something.', 'erstes')))).toBe(true)
      expect(choiceFreeTextFilled([...dialog(3), '❯ 1. Old'])).toBe(false)
    })
  })
})

describe('remoteChoiceScreen', () => {
  const shape = [{ options: 2, multiSelect: false }]
  const check = (rows: string[]) => remoteChoiceScreen(rows, shape)

  it('returns the exact visible screen for an ordinary choice, including trailing blank rows', () => {
    for (const rows of [dialog(1), [...dialog(2).map((r) => r.replace('\u276f', '  >')), '']]) {
      expect(check(rows)).toBe(rows.join('\n'))
    }
  })

  it('accepts the footer wrapped over two rows, but nothing else in them', () => {
    const wrapped = (...footer: string[]) => [...dialog(1).slice(0, -1), ...footer]
    const rows = wrapped('Enter to select · ↑/↓ to navigate · Esc to', 'cancel')
    expect(check(rows)).toBe(rows.join('\n'))
    const split = wrapped('Enter to select · ↑/↓ to navig', 'ate · Esc to cancel')
    expect(check(split)).toBe(split.join('\n'))
    for (const footer of [['Enter to select · ↑/↓ to navigate', 'Esc to cancel'], ['Allow? Enter to select · ↑/↓ to navigate · Esc to', 'cancel'],
      ['Enter to select · ↑/↓', 'to navigate · Esc to', 'cancel'],
      ['Enter to select · ↑/↓ to navigate · Esc to', '', 'cancel']]) expect(check(wrapped(...footer))).toBeUndefined()
  })

  it('requires a single hook-confirmed single-select shape matching the screen', () => {
    for (const invalid of [undefined, [], [...shape, ...shape], [{ options: 2, multiSelect: true }],
      [{ options: 3, multiSelect: false }], [{ options: NaN, multiSelect: false }]]) {
      expect(remoteChoiceScreen(dialog(1), invalid)).toBeUndefined()
    }
  })

  it('refuses permission indicators anywhere, including wrapped wording and the selected option', () => {
    for (const marker of ['Do you want to proceed?', 'Would you like to', 'WAITING FOR PERMISSION',
      'Allow this connection', 'Tab to amend', 'Ctrl+E to explain']) {
      expect(check(dialog(1).map((row) => row.replace('JWT', marker)))).toBeUndefined()
    }
    expect(check(['Do you want', '  to proceed?', ...dialog(1)])).toBeUndefined()
    expect(check(['Bash command', '> 1. Yes', '  2. No', 'Enter to select'])).toBeUndefined()
  })

  it('rejects free text, ambiguous highlights, malformed and stale layouts', () => {
    for (const rows of [
      dialog(3), dialog(3).map((row) => row.replace('Type something.', 'my answer')),
      dialog(1).slice(0, -1), dialog(1).slice(5), dialog(1).slice(7), [...dialog(1), 'new prompt'],
      ['> 2. old', ...dialog(1)], ['> malformed', ...dialog(1)],
      ...['', '  ', 'Type something.', 'Chat about this'].map((label) => dialog(1).map((r) => r.replace('JWT', label))),
      dialog(1).map((r) => r.replace('1. JWT', '0. JWT')),
      dialog(1).map((r) => r.replace('2. Session', '1. Session')),
    ]) expect(check(rows)).toBeUndefined()
  })

  it('needs a visible question after the tab header and the full navigation footer', () => {
    const noQuestion = dialog(1).filter((row) => row !== 'Which approach?')
    expect(check(['Older output', ...noQuestion])).toBeUndefined()
    for (const footer of ['Enter to select', 'Enter to select · Esc to cancel', 'Enter to select · arrows to navigate']) {
      expect(check([...dialog(1).slice(0, -1), footer])).toBeUndefined()
    }
  })

  it('vetoes competing workflow prompts and confirmation footers across wraps', () => {
    for (const competing of [
      ['Run a dynamic workflow?'], ['Run a dyna', 'mic workflow?'],
      ['Enter to confirm'], ['Enter to con', 'firm · Esc to cancel'],
      ['Enter to se', 'lect'], ['Esc to can', 'cel']
    ]) {
      const rows = dialog(2)
      rows.splice(4, 0, ...competing)
      expect(check(rows)).toBeUndefined()
    }
  })

  it('requires an exact empty placeholder without a filled suffix or continuation', () => {
    for (const label of ['Type something', 'Type something.', 'Type something...', 'Type something\u2026']) {
      const rows = dialog(1).map((row) => row.replace('Type something.', label))
      expect(check(rows)).toBe(rows.join('\n'))
      expect(check(rows.map((row) => row.replace(label, label + ' already filled')))).toBeUndefined()
      rows.splice(9, 0, '     already filled')
      expect(check(rows)).toBeUndefined()
    }
  })

  it('never truncates the selected row to fit the remote screen limit', () => {
    const rows = dialog(1)
    rows[6] += 'x'.repeat(16000 - rows.join('\n').length)
    expect(check(rows)).toBe(rows.join('\n'))
    rows[6] += 'x'
    expect(check(rows)).toBeUndefined()
  })
})
