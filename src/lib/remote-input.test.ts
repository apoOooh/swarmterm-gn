import { describe, expect, it } from 'vitest'
import { Terminal } from '@xterm/headless'
import { draftRow } from './prompt-draft'
import { BLOCKED_FIELD_MS } from './agent-state/hook-signal'
import { beforeDialog, canReadBack, detectorMessageField, heldScreen, holdsPaste, isClaudeLoginCode, remoteInput as readInput, remoteMenu, screenModel } from './remote-input'

// The message field has its own tests below.
function remoteInput(...args: Parameters<typeof readInput>) {
  return { ...readInput(...args), composer: undefined }
}

const rule = '────────────────────────────'
const placeholder = 'Type your answer (optional)'
const question = 'Question 1/1 (1 unanswered)'
const submit = 'enter to submit answer | esc to interrupt'
const freeform = [question, 'Share details.', '', '  › ' + placeholder, '', '', submit]
const status = '  gpt-5.5 high · 58% context left · dev · 5h 37% · weekly 59%'

function codex(rows: string[], expected?: string, cursor = rows.map(row => /^\s*[›»]/.test(row)).lastIndexOf(true)) {
  const plain = (i: number) => rows[i].replace(' ' + placeholder, '').replace(' Explain this codebase', '').replace(' Ask Codex to do anything', '')
  return remoteInput('codex', { rows, plain, cursor, cols: 100 }, expected)
}

describe('Claude login code', () => {
  const url = 'https://claude.ai/oauth/authorize?code=true&client_id=example'
  const rows = ['Earlier conversation', rule, '  Login', '', "  Browser didn't open? Use the URL below",
    '  to sign in (c to copy)', '', url, '', '  Hold Shift while selecting to use your',
    "  terminal's native copy", '', '  Paste code here if prompted', '  >', '', '  esc to cancel', '', '']
  const view = (lines: string[], cursor = lines.indexOf('  >')) =>
    ({ rows: lines, cursor, cols: 80, plain: (i: number) => lines[i] })

  it('requires the empty field and accepts a wrapped authorization URL and controls', () => {
    expect(isClaudeLoginCode(view(rows))).toBe(true)
    expect(remoteMenu('claude-code', view(rows))).toBeUndefined()
    expect(remoteMenu('claude-code', view(rows.map(r => r === '  >' ? '  > demo' : r)))).toBeUndefined()
    const narrow = ['Login', "Browser didn’t open? Use the URL below to", 'sign in (c to copy)',
      url.slice(0, 40), url.slice(40), 'Paste code here if promp', 'ted', '  >', 'Esc to', 'cancel']
    expect(isClaudeLoginCode({ ...view(narrow), cols: 44 })).toBe(true)
    // Ink can leave the terminal cursor at the bottom and draw its own.
    expect(isClaudeLoginCode({ ...view(rows, 16), drawnCursor: i => i === 13 ? 4 : undefined })).toBe(true)
  })

  it('rejects filled, stale, partially drawn and conflicting screens', () => {
    for (const change of ['  > code', '  > •••', '  ❯', '  ›', '  >\u200b']) {
      expect(isClaudeLoginCode(view(rows.map(row => row === '  >' ? change : row), 13))).toBe(false)
    }
    for (const changed of [
      rows.slice(3), rows.slice(0, 15), [...rows, rule, '❯ ', rule], [...rows, 'Done'],
      [...rows.slice(0, 14), '    wrapped value', ...rows.slice(14)],
      ['Quoted login transcript', ...rows.slice(2)], rows.filter(row => row !== url),
      ...[2, 4, 5, 9, 12, 15].map(index => rows.filter((_, i) => i !== index)),
      ...['http://claude.ai/oauth/authorize?a=b', 'https://claude.ai.example/oauth/authorize?a=b',
        'https://claude.ai/oauth/authorize?', 'https://claude.ai/oauth/other?a=b']
        .map(other => rows.map(row => row === url ? other : row))
    ]) expect(isClaudeLoginCode(view(changed))).toBe(false)
    expect(isClaudeLoginCode(view(rows, 15))).toBe(false)
    expect(isClaudeLoginCode({ ...view(rows), drawnCursor: () => 6 })).toBe(false)
    expect(isClaudeLoginCode({ ...view(rows), choice: [{ options: 2, multiSelect: false }] })).toBe(false)
  })
})

describe('remote blocked input', () => {
  it('keeps a Claude dialog above the message field in control, even after a paste', () => {
    const form = (selected: number, draft: string, meter = '5h 61%') => {
      const options = ['Yes', 'Not now', "Don't show again"]
      const rows = ['  Auto mode works better when it knows', '  your environment. Takes about a minute.', '',
        ...options.map((text, i) => (selected === i ? '  ❯ ' : '    ') + (i + 1) + '. ' + text),
        '', '  enter to confirm · esc to cancel', rule, '❯ ' + draft, rule, meter, '⏵⏵ auto mode on']
      return { rows, plain: (i: number) => rows[i], cursor: 9, cols: 52 }
    }
    const held = (selected: number, meter?: string) => heldScreen('claude-code', form(selected, '', meter))!
    for (const draft of ['', 'merge it into dev']) {
      const screen = form(0, draft)
      const result = readInput('claude-code', screen, draft || undefined)
      expect(result).toMatchObject({ input: 'wait', menu: true })
      expect(result.composer).toBeUndefined()
      expect(result.list).toBeUndefined()
      expect(remoteMenu('claude-code', screen)).toBeUndefined()
      expect(heldScreen('claude-code', screen)?.kind).toBe('dialog')
      expect(heldScreen('claude-code', screen, true)?.kind).toBe('request')
    }
    expect(held(1).view).not.toBe(held(0).view)
    expect(held(2, '5h 50%').view).toBe(held(2).view)
    const screen = form(2, '')
    screen.rows.splice(7, 1, '  Enter to select · ↑/↓ to navig', '  ate · Esc to cancel')
    expect(readInput('claude-code', screen).menu).toBe(true)
    screen.rows.splice(9, 0, '● Done.')
    expect(readInput('claude-code', screen).input).toBe('message')
    expect(heldScreen('claude-code', screen)).toBeUndefined()
  })

  it('never sends chat through an unfinished Codex question', () => {
    for (const tail of [[], ['  enter to sub'], ['  enter to submit answer | esc to inter']]) {
      const rows = [...freeform.slice(0, -1), ...tail]
      const screen = { rows, cols: 50, cursor: 3, plain: (i: number) => rows[i].replace(placeholder, '') }
      const result = readInput('codex', screen)
      expect(result.input).toBe('wait')
      expect(result.composer).toBeUndefined()
      expect(heldScreen('codex', screen)).toBeDefined()
      expect(remoteMenu('codex', screen)).toBeUndefined()
    }
    expect(codex([...freeform.slice(0, -1), '› Explain this codebase', status]).input).toBe('message')
    for (const text of ['Add notes', 'Select an option to add notes', placeholder]) {
      const rows = ['› ' + text, '  ? for shortcuts']
      const screen = { rows, cols: 50, cursor: 0, plain: (i: number) => rows[i] }
      expect(readInput('codex', screen).composer?.empty).toBe(false)
      expect(readInput('codex', screen, text).input).toBe('message')
      expect(heldScreen('codex', screen)).toBeUndefined()
    }
  })

  it('keeps alternate decision rows and a partially drawn ruled choice out of drafts', () => {
    for (const labels of [
      [rule, '❯ 1. Yes', '  2. No', rule], [rule, '  1. Yes', '❯ 2. No', rule],
      [rule, '❯ 1. Local', '  2. Remote', rule],
      ['  ❯ Yes', '    No', "    Don't ask again", '', '  Enter to confirm · Esc to cancel', rule, '❯ ', rule],
      ['    Yes', '    No', '  ❯ Don’t ask again', '', '  Enter to confirm · Esc to cancel', rule, '❯ ', rule],
      ['  Yes', "❯ Don't ask again", '  No'], ['  Yes', '❯ Don’t ask again'],
      ['  Yes', '❯ Not now'], ['  Yes', '❯ Don’t show again'],
    ]) {
      const screen = { rows: labels, plain: (i: number) => labels[i], cols: 80, cursor: 1 }
      const result = readInput('claude-code', screen)
      expect(result.composer, labels.join()).toBeUndefined()
      expect(result.menu).toBe(true)
      expect(heldScreen('claude-code', screen)).toBeDefined()
    }
  })

  it('reads back a Codex answer with exact wrapped controls and rejects mixed forms', () => {
    const rows = [...freeform.slice(0, -1), '  enter to sub', '  mit answer | esc to interrupt']
    expect(codex(rows)).toEqual(codex(freeform))
    expect(codex(rows.map(row => row.replace(placeholder, 'fast path')), 'fast path')).toEqual(codex(freeform))
    expect(codex([...rows.slice(0, -1), '', rows.at(-1)!]).input).toBe('wait')
    expect(codex([question, 'Which?', '  › 1. Yes', ...rows.slice(2)]).input).toBe('wait')
    expect(codex([question, 'Allow command?', ...rows.slice(2)]).input).toBe('wait')
    expect(codex([question, 'Old question', 'Question 2/2 (1 unanswered)', ...rows.slice(1)]).input).toBe('wait')
  })

  it('vetoes live menu controls, including narrow wrapped footers, but not a transcript above a prompt', () => {
    for (const rows of [
      ['Allow command?'],
      ['❯ 1. Accept', '  2. Cancel'],
      ['  1. Accept', '❯ 2. Cancel'],
      ['› 1. Yes', 'Press ent', 'er to conf', 'irm or esc to cancel'],
      ['Do you want to proceed?', '❯ Yes', '  No'],
      ['Bash command', 'Do you want to', ' proceed?', '', '❯ Yes, allow once'],
      ['› Add notes', 'tab or esc to clear notes | enter to submit answer'],
      ['❯ 1. Draft', '  2. Cancel', 'Enter to select · Esc to cancel'],
    ]) {
      expect(codex(rows).menu).toBe(true)
      expect(codex([...rows, '› My message', '  95% context left']).menu).toBe(false)
    }
  })

  it('distinguishes a verified numbered paste from mismatched choices and matching approvals', () => {
    const list = ['› 1. Review', '  2. Test']
    const body = '1. Review\r2. Test'
    expect(codex(list, body, 1).input).toBe('message')
    expect(codex(list, body, 0).menu).toBe(true)
    expect(codex(list, body + ' more', 1).menu).toBe(true)
    expect(codex(['Allow command?', ...list], body, 2).menu).toBe(true)
    expect(codex(['› 1. Yes', '  2. No'], '1. Yes\r2. No', 1).menu).toBe(true)
    expect(codex(['› Yes', '  No'], 'Yes\rNo', 1).menu).toBe(true)
  })

  it('preflights the visible paste budget before any navigation', () => {
    const field = codex(freeform)
    expect(canReadBack(field, 'x'.repeat(360))).toBe(true)
    expect(canReadBack(field, '🍎'.repeat(181))).toBe(false)
    expect(canReadBack(field, 'ä'.repeat(361))).toBe(false)
    expect(canReadBack({ ...field, cols: 400 }, 'x'.repeat(1001))).toBe(false)
    expect(canReadBack(field, 'one\rtwo\rthree\rfour')).toBe(true)
    for (const body of ['one\rtwo\rthree\rfour\rfive', 'a\tb', 'a\u202eb', '', ' text', 'text ', placeholder,
      'Type something.', 'one\r\rtwo']) expect(canReadBack(field, body)).toBe(false)
  })

  it('recognises a live empty Codex composer despite old weak blocker text above it', () => {
    for (const footer of [status, '  ? for shortcuts', '  ? for shortcuts    95% context left', '  100% context left']) {
      const rows = ['Do you want to proceed? [y/n]', 'Yes (y)', '', '› Explain this codebase', '', footer]
      const empty = codex(rows)
      expect(empty.input).toBe('message')
      const filled = rows.map(row => row.replace('Explain this codebase', 'my answer'))
      expect(codex(filled).input).toBe('wait')
      expect(codex(filled, 'my answer')).toEqual(empty)
      expect(codex(filled, 'other').input).toBe('wait')
    }
  })

  it('never infers an empty Codex chat from an old marker, hidden cursor, menu or non-dim draft', () => {
    for (const rows of [
      ['›'], ['›', status, 'Press enter to confirm or esc to cancel'],
      ['› 1. Yes', status], ['›', '2. No', status], ['›', 'allow command?  92% context left'],
      ['›', 'Press enter to confirm · 24% context left'], ['›', 'another line', '? for shortcuts'],
      ['› local draft', status], ['›', 'Do you trust the contents of this directory?'],
      ['›', 'enter to submit all'], ['›', 'esc to cancel'], ['›', 'arbitrary text']
    ]) expect(codex(rows).input).toBe('wait')
    expect(codex(['›', status], undefined, 1).input).toBe('wait')
    expect(remoteInput('codex', { rows: ['› Explain this codebase', status], cursor: 0,
      plain: () => '› Explain this codebase', cols: 80 }).input).toBe('wait')
  })

  it('requires a single plain Codex question and verifies its answer in the same form', () => {
    const empty = codex(freeform)
    expect(empty).toMatchObject({ input: 'answer', steps: 0 })
    const filled = freeform.map(row => row.replace(placeholder, 'fast path'))
    expect(codex(filled, 'fast path')).toEqual(empty)
    expect(codex(filled).input).toBe('wait')
    expect(codex(filled, 'path').input).toBe('wait')
    expect(codex(filled.map(row => row.replace('Share details.', 'Different question')), 'fast path'))
      .not.toEqual(empty)
    for (const rows of [
      freeform.slice(1), [question, ...freeform.slice(2)], [...freeform, 'Esc to cancel'],
      [question, '› 1. Yes', '  2. No', ...freeform.slice(2)],
      ...['Question 1/2 (2 unanswered)', question + ' · auto-resolves in 3s'].map(label => [label, ...freeform.slice(1)]),
      ...['Add notes', 'Select an option to add notes'].map(label => freeform.map(row => row.replace(placeholder, label))),
      ...['tab to add notes | ' + submit, '⌃x ' + submit, 'enter to submit all', 'enter to confirm']
        .map(footer => [...freeform.slice(0, -1), footer])
    ]) expect(codex(rows).input).toBe('wait')
  })

  it('reads back complete wrapped pastes through the cursor while keeping the original form', () => {
    const body = 'I would prefer the faster path, then verify every part.'
    const lines = ['  › I would prefer the fast', '    er path, then verify', '    every part.']
    const answer = [...freeform.slice(0, 3), ...lines, '', submit]
    expect(codex(answer, body, 5)).toEqual(codex(freeform))
    expect(codex(answer, body + ' more', 5).input).toBe('wait')
    expect(codex(answer, body.replace('verify', 'check'), 5).input).toBe('wait')
    expect(codex(answer, body, 4).input).toBe('wait')
    expect(codex([...lines, status], body, 2).input).toBe('message')
    expect(codex(lines, body, 2).input).toBe('message')
    const rows = [rule, '❯ I would prefer the fast', '  er path, then verify', '  every part.', rule, '? for shortcuts']
    const screen = { rows, plain: (i: number) => rows[i], cols: 40, cursor: 0 }
    expect(remoteInput('claude-code', screen, body).input).toBe('message')
    expect(remoteInput('claude-code', screen, body + 'extra').input).toBe('wait')
  })

  it('requires the empty Claude chat box with its own footer and no open choice hook', () => {
    const rows = ['old text', rule, '❯ Try a suggestion', rule, '  ? for shortcuts']
    const screen = { rows, cursor: 0, plain: () => '❯', cols: 80 }
    const check = (changed: string[]) => remoteInput('claude-code', { ...screen, rows: changed })
    expect(check(rows).input).toBe('message')
    expect(remoteInput('claude-code', { ...screen, choice: [{ options: 2, multiSelect: false }] }).input).toBe('wait')
    expect(remoteInput('claude-code', { ...screen, plain: i => rows[i] }).input).toBe('wait')
    expect(check([...rows, 'Enter to select · Esc to cancel']).input).toBe('wait')
    // A narrow or short pane can cut the footer off.
    expect(check(rows.slice(0, -1)).input).toBe('message')
    expect(check([...rows.slice(0, 3), 'some text', ...rows.slice(3)]).input).toBe('wait')
  })

  it('pins the entire Claude dialog across one-step moves and an exact free-text readback', () => {
    const dialog = (selected: number, text = 'Type something.') => [
      rule, ' ☐ Auth', 'Which approach?',
      (selected === 1 ? '❯' : ' ') + ' 1. JWT', '     Stateless tokens',
      (selected === 2 ? '❯' : ' ') + ' 2. Session', (selected === 3 ? '❯' : ' ') + ' 3. ' + text,
      rule, '  4. Chat about this', 'Enter to select · ↑/↓ to navigate · Esc to cancel'
    ]
    const shape = [{ options: 2, multiSelect: false }]
    const check = (rows: string[], expected?: string, choice = shape) =>
      remoteInput('claude-code', { rows, cursor: 0, cols: 80, plain: i => rows[i], choice }, expected)
    const start = check(dialog(1))
    expect(start).toMatchObject({ input: 'answer', steps: 2, question: dialog(1).join('\n') })
    expect(check(dialog(2))).toMatchObject({ context: start.context, steps: 1, question: dialog(2).join('\n') })
    expect(check(dialog(3))).toMatchObject({ input: 'answer', context: start.context, steps: 0 })
    expect(check(dialog(3)).question).toBeUndefined()
    expect(check(dialog(3, 'neither'), 'neither')).toEqual(check(dialog(3)))
    const wrapped = dialog(3, 'I would like to try')
    wrapped.splice(7, 0, '     both of these', '     approaches instead.')
    const body = 'I would like to try both of these approaches instead.'
    expect(check(wrapped, body)).toEqual(check(dialog(3)))
    expect(check(wrapped, body.replace('both', 'one')).input).toBe('wait')
    expect(check(wrapped, body + 'more').input).toBe('wait')
    expect(check(dialog(3, 'neither')).input).toBe('wait')
    expect(check(dialog(3, 'neither'), 'another').input).toBe('wait')
    expect(check(dialog(3), 'Type something.').input).toBe('wait')
    expect(check(dialog(3), undefined, []).input).toBe('wait')
    expect(check(dialog(3), undefined, [...shape, ...shape]).input).toBe('wait')
    expect(check(dialog(3), undefined, [{ options: 2, multiSelect: true }]).input).toBe('wait')
    expect(check(dialog(3).map(row => row.replace('JWT', 'Cookie'))).context).not.toBe(start.context)
    expect(check(dialog(3).map(row => row.replace('Which approach?', 'Different question?'))).context)
      .not.toBe(start.context)
    for (const rows of [
      dialog(3).slice(0, -1), ['Do you want to proceed?', ...dialog(3)],
      ['Run a dynamic workflow?', ...dialog(3)], [...dialog(3), 'Enter to confirm'],
      dialog(3).map(row => row.replace('  1. JWT', '❯ 1. JWT')),
      dialog(3).map(row => row.replace('❯ 3.', '  3.').replace('  4.', '❯ 4.'))
    ]) expect(check(rows).input).toBe('wait')
  })
})
describe('remote framed prompts', () => {
  it('rejects a partial Codex side question redraw inside the previous ruled chat footer', () => {
    for (const placeholder of ['Type your answer (optional)', 'Add notes', 'Select an option to add notes']) {
      const rows = [rule, '› ' + placeholder, rule, rule, 'GPT-6.3 Astra medium · weekly 75% left',
        rule, '← for agents · ? for shortcuts', '⚠ 1 warning  f2 to view']
      for (const cursor of [1, 2]) {
        const view = { rows, cursor, cols: 80, plain: (i: number) => i === 1 ? '›' : rows[i] }
        const field = readInput('codex', view)
        expect(field.input).toBe('wait')
        expect(field.composer).toBeUndefined()
      }
    }
  })

  it('recognises the ruled Codex status and warning beneath a chat with a pending side question', () => {
    const conversation = ['1 question', 'shift+← to answer', '• Ran a command', rule, '› Ask Codex to do anything', rule]
    const status = [rule, 'GPT-6.3 Astra medium · weekly 75% left · 197K used · 23.9M',
      'in · 55K out [Main] [default]', rule, '────────────']
    const shortcut = '← for agents · ? for shortcuts'
    const warning = '⚠ 1 warning  f2 to view'
    for (const tail of [[shortcut, warning], [shortcut + '    ' + warning]]) {
      expect(codex([...conversation, ...status, ...tail]).input).toBe('message')
      expect(codex([...conversation, ...status, 'Allow command?', ...tail]).input).toBe('wait')
      expect(codex([...conversation, ...status, 'press enter to confirm', ...tail]).input).toBe('wait')
      expect(codex([...conversation, ...status, '› 1. Yes', '2. No', ...tail]).input).toBe('wait')
    }
    expect(codex([rule, '› hello', rule, ...status, warning], 'hello').input).toBe('message')
  })

  it('reads the Codex 0.179 working composer and model completion without consuming approvals', () => {
    const status = 'gpt-5 default · C:\\project ·'
    const empty = codex([rule, '› Ask Codex to do anything', rule, status + ' Examp…',
      '← for agents · esc to interrupt    ⚠ 1 warning · f2 to view'])
    expect(empty.input).toBe('message')
    const rows = ['› /model  gpt-5 · choose model and reasoning effort', rule, '› /model', rule, status, 'Example turn']
    expect(codex(rows, '/model').context).toBe(empty.context)
    expect(codex([...rows.slice(0, -1), 'Enter to confirm'], '/model').input).toBe('wait')
    expect(codex([...rows.slice(0, -1), '1. Yes'], '/model').input).toBe('wait')
    expect(codex([...rows.slice(0, -2), status + ' enter to confirm ·', 'Example turn'], '/model').input).toBe('wait')
    expect(codex(['›', 'esc to interrupt']).input).toBe('wait')
  })

  it('recognises Codex 0.179 paired rules, with the hint disappearing on paste', () => {
    const empty = codex([rule, '› Explain this codebase', rule, '? for shortcuts'])
    expect(empty.input).toBe('message')
    const model = 'GPT-6-Sol default · Context 100% left'
    expect(codex([rule, '› Explain this codebase', rule, model,
      '← for agents · ? for shortcuts     ⚠ 1 warning · f2 to view'])).toEqual(empty)
    expect(codex([rule, '›', rule, 'GPT-6-Sol default · G:\\fixture\\work', '← for agents · ? for shortcuts']))
      .toEqual(empty)
    const menu = codex(['Select a Model for Persistent Mode', '› 1. GPT-6.3-Astra', 'enter select · esc back'], undefined, 2)
    expect(menu).toMatchObject({ input: 'wait', menu: true })
    for (const footer of [[], [model, '⚠ 2 warnings · f2 to view'], [status], ['gpt-5.5 xhigh · 58% context left · dev', '5h 37% · weekly 59%']]) {
      const rows = [rule, '› /persistent', rule, ...footer]
      expect(codex(rows, '/persistent')).toEqual(empty)
      expect(codex(rows).input).toBe('wait')
      expect(codex(rows, '/goal').input).toBe('wait')
    }
    for (const rows of [
      ['›', rule, '? for shortcuts'], [rule, '›', rule, 'enter to submit answer | esc to interrupt'],
      [rule, '›', rule, '1. Yes', '2. No', '? for shortcuts'],
      [rule, '›', rule, status, 'Press ent', 'er to confirm'],
    ]) expect(codex(rows).input).toBe('wait')
  })

  it('accepts a Codex project and branch only below a framed model prompt', () => {
    const model = 'GPT-6.3-Astra medium'
    for (const footer of [
      [model + ' · weekly 54% left ·', '1.87M used · 249M in · 276K out', '[default]', '← for agents    ⚠ 1 warning · f2 to view'],
      [model + ' · 276K out · $123.45 [default]'],
      [model + ' · weekly 22% left · 584…', '← for agents    ⚠ 2 warnings · f2 to view'],
      [model + ' · weekly 22% left ·', '584M in · 653K out · ~$1,234.56', '[default]'],
      [model + ' · weekly 22% left ·', '584M in · 653K out · ~$123.45'],
      [model + ' · weekly 22% left ·', '584M in · 653K out', '[default]  ⚠ 2 warnings · f2 to view'],
      [model + ' · claude'],
      [model + ' · 0 in · 0 out', '← for agents     ⚠ 1 warning · f2 to view'],
      [model + ' · claude · master ·', '0 in · 0 out', '← for agents'],
      [model + ' · claude · master · 0', 'in · 0 out', '← 3 agents'],
      [model + ' · claude · main'],
      [model + ' · project · fix/model · 5h 37% · weekly 59%'],
      [model + ' · project · fix/model', '· 5h 37% · weekly 59%', '← for agents · ? for shortcuts'],
    ]) {
      const blank = codex([rule, '›', rule, ...footer])
      expect(blank.input).toBe('message')
      expect(codex([rule, '› /model', rule, ...footer], '/model')).toEqual(blank)
    }
    for (const rows of [
      ['›', model + ' · claude'],
      ['›', model + ' · weekly 54% left', '[default]'],
      [rule, '›', rule, model + ' · weekly 54% left', '[default]', 'Enter to select'],
      [rule, '›', rule, model + ' · weekly 54% left', '[default] 1. Yes'],
      [rule, '›', rule, '[default]'],
      [rule, '›', rule, 'Something else · claude'],
      [rule, '›', rule, model + ' · claude · esc back'],
      [rule, '›', rule, model + ' · claude', 'enter select · esc back'],
      [rule, '›', rule, model + ' · claude', '1. Yes', '2. No'],
      [rule, '› draft', rule, model + ' · claude'],
    ]) expect(codex(rows).input).toBe('wait')
  })

  it('uses the framed Codex model, independent of decorative widgets but never over controls', () => {
    const border = '─'.repeat(44)
    const frame = [border, '›', border, '  GPT-6.3-Astra low · weekly 22% left ·', '  584M in · 653K out · cost $1,234.56']
    const check = (rows: string[], cursor = 1) =>
      readInput('codex', { rows, cursor, cols: 44, plain: i => rows[i] }).input
    expect(check(frame)).toBe('message')
    for (const hint of ['← 3 agents · esc to interrupt', '← 3 agents · ? for shortcuts']) {
      expect(check([...frame, hint, '⚠ 2 warnings · f2 to view'])).toBe('message')
    }
    expect(check(frame, 0)).toBe('wait')
    for (const control of ['[y/n]', 'Do you want to proceed', 'Press ent', 'Allow command?']) {
      expect(check([...frame, control, '[default]'])).toBe('wait')
    }
    expect(check([border, '›', border, 'GPT-6.3-Astra low · weekly 22% left · › …'])).toBe('wait')
    for (const tail of ['1. Yes', 'Enter to select', 'Allow command?', 'esc back', '› pending']) {
      expect(check([...frame, tail])).toBe('wait')
    }
  })

  it('rejects mismatched Codex completions above the composer', () => {
    const check = (text: string, ...suggestions: string[]) =>
      codex([...suggestions, rule, '› ' + text, rule], text).input
    expect(check('/goal', '› /goal  use persistent mode for long-running tasks')).toBe('message')
    expect(check('/goal clear', '› clear')).toBe('message')
    expect(check('/goal pause', '› pause')).toBe('message')
    expect(check('/goal', '› clear', '  edit', '  pause', '  resume')).toBe('wait')
    expect(check('/goal c', '› clear')).toBe('wait')
    expect(check('/goal', '› /clear')).toBe('wait')
  })

  it('allows any Claude status rows but refuses embedded menu controls', () => {
    const status = ['Opus 5.5 high ███░░░░░ 412k/1.0M', '5h █████░░░ 63% | 7d ███░░░░░ 41%',
      '⎇ dev | cache 91% (warm 4m left) | agents 2 (≈31k, ≈$0.84) | mcp ✓', '\u2800',
      'in ████████ 125k | out ████████ 13k', 'tools ████████ 11k', '■ cached 80% ■ written 20%']
    function check(footer: string[], text = '') {
      const rows = [rule, '❯ ' + text, rule, ...footer, '? for shortcuts']
      return remoteInput('claude-code', { rows, cursor: 1, cols: 80, plain: i => rows[i] }, text || undefined)
    }
    for (const text of ['', '/goal clear', 'normal message']) {
      expect(check(status, text).input).toBe('message')
      expect(check(status.slice(0, 2), text).input).toBe('message')
      for (const extra of [['ent', 'er to confirm'], ['1. Yes', '2. No'], ['❯ Allow'], ['esc to close']])
        expect(check([...extra, ...status], text).input).toBe('wait')
      for (const extra of [['unknown'], ['tests ok · 3 permissions left'], ['✔ write the docs', '◻ run it']])
        expect(check([...extra, ...status], text).input).toBe('message')
    }
  })
})
describe('Claude 2.1.353 input', () => {
  const auto = '⏵⏵ auto mode on (shift+tab to cycle)'
  const check = (body: string, footer: string, pasted?: string) => {
    const rows = [rule, '❯\u00a0' + body, rule, footer]
    return remoteInput('claude-code', { rows, cursor: 0, cols: 100, plain: i => rows[i].trimEnd() }, pasted)
  }

  it('matches xterm cells with NBSP, an unpainted cell and a regular styled usage hint', async () => {
    const term = new Terminal({ allowProposedApi: true, cols: 100, rows: 4 })
    try {
      const row = '❯\u00a0\x1b[36m/goal\x1b[0m\x1b[C \x1b[90m[<condition> | clear]\x1b[0m'
      await new Promise<void>(resolve => term.write([rule, row, rule, auto].join('\r\n'), resolve))
      const buffer = term.buffer.active
      const rows = Array.from({ length: 4 }, (_, i) => buffer.getLine(i)!.translateToString(true))
      const plain = (i: number) => draftRow(buffer.getLine(i)!, buffer.getNullCell(), term.cols).text
      expect(plain(1)).toBe('❯\u00a0/goal  [<condition> | clear]')
      expect(remoteInput('claude-code', { rows, plain, cursor: 3, cols: 100 }, '/goal').input).toBe('message')
    } finally {
      term.dispose()
    }
  })

  it('pins manual mode across shortcut changes and vetoes a switch to auto', () => {
    const manual = '⏸ manual mode on'
    const empty = check('', manual + ' · ? for shortcuts · ← for agents')
    expect(empty.input).toBe('message')
    expect(check('/goal  [<condition> | clear]', manual, '/goal')).toEqual(empty)
    expect(check('test', manual, 'test')).toEqual(empty)
    expect(check('test', auto, 'test').context).not.toBe(empty.context)
    expect(check('test', manual + ' · esc to cancel', 'test').input).toBe('wait')
  })

  it('pins auto mode across the disappearing agents hint and matches only exact usage text', () => {
    const empty = check('', auto + ' · ← for agents')
    expect(empty.input).toBe('message')
    for (const [command, hint] of [
      ['/goal', '  [<condition> | clear]'], ['/context', '  [all]'], ['/cost', ''],
      ['/goal clear', ''], ['/goal Check tests', ''], ['test', ''],
    ]) {
      expect(check(command + hint, auto, command)).toEqual(empty)
      expect(check(command + hint, auto).input).toBe('wait')
      expect(check(command + hint + ' other', auto, command).input).toBe('wait')
      expect(check(command + hint, auto + ' · enter to confirm', command).input).toBe('wait')
    }
    expect(check('/goal  [all]', auto, '/goal').input).toBe('wait')
    expect(check('/goal clear', auto, '/goal').input).toBe('wait')
    expect(check('/goal clear', '? for shortcuts', '/goal clear').context).not.toBe(empty.context)
  })
})
describe('ConPTY padding', () => {
  it.each(['codex', 'claude-code'])('reads only exact %s messages through literal right padding', async agent => {
    const term = new Terminal({ allowProposedApi: true, cols: 100, rows: 4 })
    try {
      const prefix = agent === 'codex' ? '› ' : '❯\u00a0'
      const footer = agent === 'codex' ? 'GPT-6-Sol default · ~\\work' : '⏸ manual mode on'
      for (const body of ['/goal clear', 'normal  message']) {
        const row = prefix + body + '   '
        await new Promise<void>(resolve => term.write('\x1b[H' + [rule, row, rule, footer].join('\r\n'), resolve))
        const buffer = term.buffer.active
        const rows = Array.from({ length: 4 }, (_, i) => buffer.getLine(i)!.translateToString(true))
        const plain = (i: number) => draftRow(buffer.getLine(i)!, buffer.getNullCell(), term.cols).text
        expect(rows[1]).toBe(row)
        expect(plain(1)).toBe(prefix + body)
        const screen = { rows, plain, cursor: 1, cols: 100 }
        expect(remoteInput(agent, screen, body).input).toBe('message')
        expect(remoteInput(agent, screen, body.slice(0, -1)).input).toBe('wait')
        expect(remoteInput(agent, { ...screen, plain: () => prefix }, body).input).toBe('wait')
        expect(remoteInput(agent, { ...screen, rows: [...rows, 'enter to confirm'] }, body).input).toBe('wait')
        rows[1] += '\u00a0'
        expect(remoteInput(agent, screen, body).input).toBe('wait')
      }
    } finally {
      term.dispose()
    }
  })

  it('recognises fast mode but refuses queue hints during warmup', () => {
    const model = 'GPT-6-Sol default fast · ~\\AppData\\Local\\Temp\\fixture\\work'
    const rows = [rule, '› Explain this codebase', rule, model]
    expect(codex(rows).input).toBe('message')
    expect(codex([...rows, 'tab to queue message']).input).toBe('wait')
    expect(codex([rule, '›', rule, 'GPT-6-Sol default fast · Context 100% left']).input).toBe('message')
  })
})
describe('CLI menus', () => {
  const top = '▔'.repeat(40)
  const menu = (agent: string, rows: string[]) => remoteMenu(agent, { rows })
  const codexMenu = (title: string, ...rows: string[]) =>
    ['• Do you want to continue? Allow command?', '', '  ' + title, '', ...rows, '', '  enter select · esc back']

  it('recognises menus the CLI opens, whatever the transcript above says', () => {
    for (const footer of [
      '↑/↓ to navigate · s to use this session only · enter to save · esc to cancel',
      '←/→ to adjust · s to use this session only · enter to save · esc to cancel',
      '↓ to navigate · ↑ to switch tabs · esc to go back', '↑/↓ to navigate · space to toggle · / to search · esc to close',
    ]) expect(menu('claude-code', ['Do you want to proceed?', top, '  Select model', '❯ 1. Opus', '  2. Haiku', footer]))
      .toMatchObject({ confirm: false })
    const rows = codexMenu('Select Model and Effort', '› 1. GPT-6.3-Astra (current)', '  2. GPT-6.2-Sol')
    const first = menu('codex', rows)
    expect(first).toMatchObject({ confirm: false })
    const moved = rows.map(row => row.replace('› 1', '  1').replace('  2', '› 2'))
    expect(menu('codex', moved)!.view).not.toBe(first!.view)
  })

  it('asks for consent on permission menus and yes or no decisions', () => {
    expect(menu('codex', codexMenu('Update Model Permissions', '  1. Ask for approval', '› 3. Full Access')))
      .toMatchObject({ confirm: true })
    expect(menu('codex', codexMenu('Enable full access?', '› 1. Yes, continue anyway', '  2. Go back')))
      .toMatchObject({ confirm: true })
    const config = (row: string) => menu('claude-code', [top, '  Settings  Status   Config', row, '  Dynamic workflows   off', 'space to toggle · esc to close'])
    expect(config('❯ Default permission mode   Auto mode')).toMatchObject({ confirm: true })
    expect(config('❯ Theme   Dark')).toMatchObject({ confirm: false })
    expect(menu('claude-code', [top, 'Switch model?', '❯ 1. Yes, switch', '  2. No, go back', 'Enter to confirm · Esc to cancel']))
      .toMatchObject({ confirm: true })
  })

  it('finds the title below a plain rule and above an unnumbered list', () => {
    expect(menu('claude-code', ['Would you like to proceed?', rule, 'old', rule, '  Permissions', '❯ 1. Add a new rule…', 'esc to cancel']))
      .toMatchObject({ confirm: true })
    const theme = menu('claude-code', ['clock 1', rule, '  Theme', '❯ Dark', 'enter to select · esc to cancel'])
    expect(theme).toMatchObject({ confirm: false })
    expect(menu('claude-code', ['clock 2', rule, '  Theme', '❯ Dark', 'enter to select · esc to cancel'])).toEqual(theme)
    expect(menu('claude-code', [rule, 'Do you want to proceed?', rule, '❯ 1. Run', 'esc to cancel'])).toBeUndefined()
    expect(menu('codex', ['permission is fine', '', '  Sandbox mode', '', '› Read only', '  Other', '', 'enter select · esc back']))
      .toMatchObject({ confirm: true })
  })

  it('keeps the Codex title for every highlighted row, apart from lists in the transcript', () => {
    for (const list of [['› Read only', '  Other'], ['  Read only', '› Other']])
      for (const above of [[], ['1. Do this', '2. Do that', '']])
        expect(menu('codex', [...above, '  Sandbox mode', '', ...list, '', 'enter select · esc back'])).toMatchObject({ confirm: true })
    expect(menu('codex', ['Allow command?', '', 'Select a model', '  1. Astra', '› 2. Sol', 'enter select · esc back']))
      .toMatchObject({ confirm: false })
  })

  it('is never an agent request, a question, a startup check or an ordinary prompt', () => {
    for (const rows of [
      ['Would you like to run the following command?', '$ rm x', '› 1. Yes, proceed (y)', 'Press enter to confirm or esc to cancel'],
      ['Reason', ...Array(30).fill('  long command'), '› 1. Yes, proceed (y)', '  2. No', 'Press enter to confirm or esc to cancel'],
      ['Do you trust the contents of this directory?', '› 1. Yes, continue', 'Press enter to continue · esc to exit'],
      ['Question 1/1', '› 1. JWT', 'enter to submit answer | esc to interrupt'],
      ['› Ask Codex', status],
      ['Allow the files MCP server to run tool "write"?', '', '› 1. Allow', '  2. Always allow', 'enter to submit | esc to cancel'],
    ]) expect(menu('codex', rows), rows[0]).toBeUndefined()
    for (const rows of [
      [rule, 'Bash command', 'Do you want to proceed?', '❯ 1. Yes', '  2. No', 'Esc to cancel · Tab to amend · ctrl+e to explain'],
      ['Do you want to', ' make this edit?', '❯ 1. Yes', 'Esc to cancel'],
      ['Ready to code?', 'Would you like to proceed?', '❯ 1. Yes, and use auto mode', 'esc to cancel'],
      ['New MCP server found in this project: x', '❯ 1. Use this', 'Enter to confirm · Esc to cancel'],
      [rule, '❯ ', rule, '? for shortcuts'],
    ]) expect(menu('claude-code', rows), rows[1]).toBeUndefined()
    const open = [top, '❯ 1. A', 'Enter to select · Esc to cancel']
    expect(remoteMenu('claude-code', { rows: open, choice: [{ options: 2, multiSelect: false }] })).toBeUndefined()
    expect(menu('terminal', open)).toBeUndefined()
  })
})
describe('CLI status', () => {
  it('recognizes narrow effort changes under a clipped Claude session title', () => {
    const title = ' How many more open box or stuff to do is… ─'
    const rows = ['✻ Waiting for 1 background agent to finish', '', title, '❯\u00a0', '─'.repeat(44),
      '  5h █░ 13%', '  Opus 5.6 low ███░░░', '⏵⏵ auto mode on (shift+tab to cycle) · …']
    const check = (expected?: string) => readInput('claude-code',
      { rows, plain: i => rows[i], cursor: 3, cols: 44 }, expected).input
    expect(check()).toBe('message')
    expect(screenModel('claude-code', rows)).toEqual({ name: 'Opus 5.6', effort: 'low' })
    rows[2] = title.replace('How many', '進行状況')
    const rowWidth = (i: number) => rows[i].length + (i === 2 ? 4 : 0)
    expect(readInput('claude-code', { rows, plain: i => rows[i], cursor: 3, cols: 44, rowWidth }).input).toBe('message')
    expect(screenModel('claude-code', rows, rowWidth)?.effort).toBe('low')
    rows[2] = title
    rows[3] += '/effort low'
    expect(check('/effort low')).toBe('message')
    expect(check('/effort')).toBe('wait')
    const wrapped = [title, '❯ /effort  <low|medium|high|xhigh|max|auto|', '  ultracode [on|off]>', rows[4], '  low    Less reasoning']
    const slash = () => readInput('claude-code',
      { rows: wrapped, plain: i => wrapped[i], cursor: 1, cols: 44 }, '/effort').input
    expect(slash()).toBe('message')
    wrapped[2] += ' extra'
    expect(slash()).toBe('wait')
    rows[2] = ' A quote from the chat… ─'
    expect(check('/effort low')).toBe('wait')
    expect(screenModel('claude-code', rows)).toBeUndefined()
    rows.splice(0, 4, 'Allow editing?', '  ❯ 1. Yes', '    2. No', 'Enter to confirm · Esc to cancel', title, '❯')
    expect(check()).not.toBe('message')
  })

  it('reads model and effort only from the row below the composer', () => {
    const model = (agent: string, ...footer: string[]) => screenModel(agent, ['Opus 4.1 low', rule, '❯', rule, ...footer])
    expect(model('codex', '  GPT-6.3-Astra low · weekly 76% left · 0 in · 0 out')).toEqual({ name: 'GPT-6.3-Astra', effort: 'low' })
    expect(model('codex', 'gpt-6.1 Terra xhigh fast · dev')).toEqual({ name: 'gpt-6.1 Terra', effort: 'xhigh' })
    expect(model('codex', 'GPT-6-Sol default · ~\\work')).toEqual({ name: 'GPT-6-Sol', effort: undefined })
    expect(model('codex', 'dev · 5h 37%')).toBeUndefined()
    expect(model('claude-code', '  Opus 5.6 medium ░░░░ 0/1.0M')).toEqual({ name: 'Opus 5.6', effort: 'medium' })
    expect(model('claude-code', '5h █░ 13% | 7d ██ 81% | Fable 5.2 (1M) high ░░')).toEqual({ name: 'Fable 5.2', effort: 'high' })
    expect(model('claude-code', 'Haiku 5.5 ░░░')).toEqual({ name: 'Haiku 5.5', effort: undefined })
    expect(model('claude-code', 'ask Opus 5.6 high about it', '? for shortcuts')).toBeUndefined()
    expect(screenModel('claude-code', ['Opus 5.6 high'])).toBeUndefined()
    expect(screenModel('claude-code', [rule, 'Select model', rule, 'Opus 5.6 is faster'])).toBeUndefined()
  })

  it('accepts any coloured argument hint behind a pasted command, but no typed text', async () => {
    const check = async (row: string, pasted: string) => {
      const term = new Terminal({ allowProposedApi: true, cols: 80, rows: 5 })
      try {
        await new Promise<void>(resolve => term.write(
          [rule, '❯\u00a0' + row, rule, '⏵⏵ auto mode on (shift+tab to cycle) · ← 5 agents'].join('\r\n'), resolve))
        const buffer = term.buffer.active
        const rows = Array.from({ length: 5 }, (_, i) => buffer.getLine(i)!.translateToString(true))
        const plain = (i: number) => draftRow(buffer.getLine(i)!, buffer.getNullCell(), term.cols).text
        const typed = (i: number) => Array.from(plain(i), (ch, x) =>
          buffer.getLine(i)!.getCell(x)!.isFgDefault() ? ch : ' ').join('')
        return remoteInput('claude-code', { rows, plain, typed, cursor: 1, cols: 80 }, pasted).input
      } finally {
        term.dispose()
      }
    }
    const command = '\x1b[36m/effort\x1b[0m'
    const hint = '\x1b[38;2;168;168;168m[low|medium|high|xhigh|max|auto]\x1b[0m'
    expect(await check(command + '  ' + hint, '/effort')).toBe('message')
    expect(await check(command + '  ' + hint, '/model')).toBe('wait')
    expect(await check(command + '  high', '/effort')).toBe('wait')
    expect(await check(command + '  ' + hint + ' x', '/effort')).toBe('wait')
    expect(await check(command + ' high', '/effort high')).toBe('message')
  })
})
describe('message field', () => {
  const read = (agent: string, rows: string[], pasted?: string, extra: Partial<Parameters<typeof readInput>[1]> = {}) =>
    readInput(agent, {
      rows, cols: 100, cursor: rows.map(row => /^\s*[›»❯]/.test(row)).lastIndexOf(true),
      plain: i => rows[i].replace(/\s(?:Try "[^"]*"|Press up to edit.*|Explain this codebase)$/, ''), ...extra,
    }, pasted).composer
  const claude = (text: string | string[], ...footer: string[]) =>
    [rule, ...[text].flat().map((row, i) => (i ? '  ' : '❯\u00a0') + row), rule, ...footer]

  it('reads our notice back from a field that shows only its end', () => {
    const rows = ['─── ↑ 9 more ──────────', '  for the next session. Then end your', '  turn.', rule, '  ⏵⏵ auto mode on']
    const live = readInput('claude-code', { rows, cols: 44, cursor: 2, plain: i => rows[i] }, 'Write a note for the next session. Then end your turn.')
    expect(live).toMatchObject({ input: 'wait', composer: { empty: false, scrolled: true } })
    expect(live.menu).toBeFalsy()
    expect(holdsPaste(live.composer!, 'Write a note for the next session. Then end your turn.')).toBe(true)
    expect(holdsPaste(live.composer!, 'Write a note for the next session. Then end your turn. Now.')).toBe(false)
  })

  it('recovers scrolled drafts without losing the first visible word or mistaking one for an empty field', () => {
    const top = '─── ↑ 15 more ──────────'
    const named = '─── ↑ 3 more  So what work is remaining u… ─'
    const visible = [named, '  pretty sure it was not my list, uh, or', '  anything in this direction. Continue', '  playing.', rule, '  Opus 5.6 medium', '  agents 2 (18 total)']
    const scrolled = read('claude-code', visible)!
    expect(scrolled).toMatchObject({ empty: false, scrolled: true })
    expect(holdsPaste(scrolled, 'I am pretty sure it was not my list, uh, or anything in this direction. Continue playing.')).toBe(true)
    expect(holdsPaste(scrolled, 'A different message. Continue playing.')).toBe(false)
    expect(read('claude-code', [...visible, 'Enter to confirm · Esc to cancel'])).toBeUndefined()
    expect(read('claude-code', [named, '❯ 1. Yes', '  2. No', rule])).toBeUndefined()
    const bottom = '─── ↓ 2 more ──────────'
    const rows = [top, '  some words', '  at the end', rule, '  ⏵⏵ auto mode on']
    const draft = read('claude-code', rows)!
    expect(draft).toEqual({ empty: false, scrolled: true, text: '  some words\n  at the end' })
    expect(holdsPaste(draft, 'A long message with some words at the end')).toBe(true)
    expect(holdsPaste(draft, 'A different message at the end')).toBe(false)
    expect(read('claude-code', [top, '', rule])?.empty).toBe(false)
    expect(read('claude-code', [rule, '❯ ', bottom])?.empty).toBe(false)
    expect(read('claude-code', [...rows, 'Enter to confirm · Esc to cancel'])).toBeUndefined()
    expect(read('claude-code', [top, '❯ 1. Yes', '  2. No', rule])).toBeUndefined()
  })

  it('finds the empty Claude field in every mode, hint and status line, also in a narrow pane', () => {
    const cycle = '(shift+tab to cycle)'
    for (const footer of [
      [], ['? for shortcuts'], ['⏸ manual mode on · ← 5 agents'], ['⏵⏵ accept edits on ' + cycle + ' · ← 5 agents'],
      ['⏸ plan mode on ' + cycle], ['⏵⏵ bypass permissions on ' + cycle + ' · esc to interrupt'],
      ['⏵⏵ auto mode on ' + cycle + ' · ← 5 agents · /plan to plan first'],
      ['⏵⏵ auto mode on ' + cycle + ' · 1 shell · ↓ to manage'], ['⏵⏵ accept edits on (shift+tab', 'to cycle) · esc to', 'interrupt'],
      ['5h ████░░░░ 54% | Opus 5.6 medium', '\u2800', '⏵⏵ auto mode on ' + cycle], ['my line · permission set A', '⏸ plan mode on'],
      ['⏵⏵ auto mode on', '● main', '◯ Explore  Find the tests  12s'], ['~/work ─── dev', '────────────', '⏸ manual mode on'],
    ]) {
      expect(read('claude-code', claude('', ...footer)), footer.join()).toEqual({ empty: true, text: '' })
      expect(read('claude-code', claude('mine', ...footer)), footer.join()).toMatchObject({ empty: false })
    }
    const labelled = claude('')
    labelled[0] = '──────── review ──'
    expect(read('claude-code', labelled)?.empty).toBe(true)
  })

  it('takes a dim placeholder for empty, also behind a cursor the CLI drew itself', () => {
    expect(read('claude-code', claude('Try "fix lint errors"'))?.empty).toBe(true)
    const rows = claude('Press up to edit queued messages', '⏵⏵ auto mode on')
    const plain = (i: number) => i === 1 ? '❯\u00a0P' : rows[i]
    expect(read('claude-code', rows, undefined, { plain, drawnCursor: i => i === 1 ? 2 : undefined })?.empty).toBe(true)
    expect(read('claude-code', rows, undefined, { plain })?.empty).toBe(false)
    // One typed letter with a dim suggestion behind the drawn cursor.
    expect(read('claude-code', rows, undefined, { plain: i => i === 1 ? '❯\u00a0Pr' : rows[i], drawnCursor: () => 3 })?.empty)
      .toBe(false)
  })

  it('is absent while a dialog, a question, an approval or a viewer is open', () => {
    const top = '▔'.repeat(40)
    const setup = [...claude(''), top, '  Teach auto mode about your environment?', '', '  ❯ Also scan shell history     on',
      '    Continue', '', '  ↑/↓ to navigate · space to toggle · esc to cancel']
    for (const [rows, kind] of [
      [setup, 'dialog'], [setup.slice(3), 'dialog'],
      [[top, '  Rewind', '', '  Nothing to rewind to yet.', '', '  esc to cancel'], 'dialog'],
      [['Auto mode can learn your environment: set it up?', '❯ 1. Run auto mode setup', '  2. Not now'], 'dialog'],
      [[rule, 'Bash command', 'Do you want to proceed?', '❯ 1. Yes', '  2. No', 'Esc to cancel · Tab to amend'], 'request'],
      [[rule, ' ☐ Auth', 'Which one?', '❯ 1. JWT', '  2. Session', rule, '  4. Chat about this',
        'Enter to select · ↑/↓ to navigate · Esc to cancel'], 'dialog'],
      [['Some output', 'Save and close editor to continue...'], 'other'],
      [['Showing detailed transcript · ctrl+o to toggle'], 'other'],
    ] as const) {
      expect(read('claude-code', [...rows]), rows[1]).toBeUndefined()
      expect(heldScreen('claude-code', { rows: [...rows], cols: 80, cursor: 0, plain: i => rows[i] })?.kind, rows[1]).toBe(kind)
    }
    const screen = { rows: claude('', '⏵⏵ auto mode on'), cols: 80, cursor: 0, plain: () => '❯' }
    expect(heldScreen('claude-code', screen)).toBeUndefined()
    expect(heldScreen('claude-code', { ...screen, rows: ['', ''] })).toBeUndefined()
    // An agent's own report of an approval wins over an unknown wording.
    const unknown = { ...screen, rows: ['New wording', '❯ Go'], plain: (i: number) => ['New wording', '❯ Go'][i] }
    expect(heldScreen('claude-code', unknown)?.kind).toBe('other')
    expect(heldScreen('claude-code', unknown, true)?.kind).toBe('request')
    expect(heldScreen('claude-code', { ...unknown, choice: [{ options: 2, multiSelect: true }] }, true)?.kind).toBe('dialog')
  })

  it('reads Codex with its own or a custom status line, but no list or approval', () => {
    for (const footer of [['  ? for shortcuts'], ['  my own status · main'], []])
      expect(read('codex', ['• Working (3s • esc to interrupt)', '', '› Explain this codebase', '', ...footer])?.empty).toBe(true)
    expect(read('codex', ['› first', '  second', '', '  my status'])).toEqual({ empty: false, text: ' first\n  second' })
    for (const rows of [
      ['Allow command?', '› 1. Yes, proceed (y)', '  2. No', 'Press enter to confirm or esc to cancel'],
      ['Resume a session', '› 2 hours ago  Fix', '', '  enter to resume   esc to start new'],
    ]) expect(read('codex', rows)).toBeUndefined()
    const rows = ['Would you like to run the following command?', '› 1. Yes, proceed (y)', '  2. No', '', 'Press enter to confirm or esc to cancel']
    expect(heldScreen('codex', { rows, cols: 80, cursor: 1, plain: i => rows[i] })?.kind).toBe('request')
  })

  it('reads back a shell command behind its own marker, and never takes the empty shell field for a prompt', () => {
    const shell = (text: string) => [rule, '! ' + text, rule, '! for shell mode']
    expect(read('claude-code', shell('git status'), '!git status')).toEqual({ empty: false, text: '! git status' })
    expect(read('claude-code', shell('git status'))?.empty).toBe(false)
    expect(read('claude-code', shell(''))?.empty).toBe(false)
    expect(readInput('claude-code', { rows: shell(''), cols: 80, cursor: 1, plain: i => shell('')[i] }).input).toBe('wait')
    const codex = ['› earlier', '', '! ls', '', '  ? for shortcuts']
    expect(read('codex', codex, '!ls', { cursor: 2 })).toMatchObject({ empty: false, text: '! ls' })
    expect(read('codex', codex, undefined, { cursor: 2 })).toMatchObject({ empty: false, text: '! ls' })
    expect(read('codex', ['› earlier', '', '!', '', '  ? for shortcuts'], undefined, { cursor: 2 })).toEqual({ empty: false, text: '!' })
    // Only the marker counts, not a later line of a message.
    const lines = ['› Look at this', '  !!!', '', '  my status']
    for (const body of [undefined, 'Look at this\r!!!'])
      expect(read('codex', lines, body, { cursor: 1 })?.text).toContain('Look at this')
    expect(read('codex', ['! output', '', '› ', '', '  ? for shortcuts'], undefined, { cursor: 2 })?.empty).toBe(true)
  })

  it('keeps every typed character when the marker is dim, which Codex only does for a disabled field', () => {
    for (const text of ['', 'y', 'yes, go on']) {
      const rows = claude(text, '⏵⏵ auto mode on')
      const dim = (i: number) => i === 1 ? '  ' + text : rows[i]
      expect(read('claude-code', rows, undefined, { plain: dim })).toMatchObject({ empty: !text })
      if (text) expect(read('claude-code', rows, text, { plain: dim })?.text.trim()).toBe(text)
      const codex = ['› ' + text, '', '  ? for shortcuts']
      expect(read('codex', codex, undefined, { plain: i => i ? codex[i] : '  ' + text })).toBeUndefined()
      expect(read('codex', codex)?.empty).toBe(!text)
    }
  })

  it('takes a Codex status line with any path or branch, and a numbered draft above it', () => {
    for (const status of ['GPT-6-Sol default · ~\\work\\permission-service', 'gpt-6-sol high · fix-permissions · 3 agents']) {
      expect(read('codex', ['› Explain this codebase', '', '  ' + status])?.empty).toBe(true)
      expect(readInput('codex', { rows: ['›', '', status], cols: 80, cursor: 0, plain: i => ['›', '', status][i] }).composer?.empty).toBe(true)
    }
    const list = ['› 1. Fix a', '  2. Fix b', '']
    expect(read('codex', [...list, '  GPT-6-Sol default · ~\\work'], undefined, { cursor: 1 })).toMatchObject({ empty: false })
    expect(read('codex', [...list, '  unknown'], undefined, { cursor: 1 })).toBeUndefined()
    const maybe = (footer: string, first = list) => readInput('codex',
      { rows: [...first, footer], cols: 80, cursor: 1, plain: i => [...first, footer][i] }).list
    expect(maybe('  unknown')).toMatchObject({ empty: false })
    expect(maybe('  press enter to confirm')).toBeUndefined()
    expect(maybe('  unknown', ['› 1. Yes, proceed', '  2. No', ''])).toBeUndefined()
    expect(read('codex', [...list, '  press enter to confirm'], undefined, { cursor: 1 })).toBeUndefined()
    const approval = ['› 1. Yes, proceed', '  2. No', '', '  GPT-6-Sol default · ~\\work']
    expect(read('codex', approval, undefined, { cursor: 1 })).toBeUndefined()
  })

  it('never reads old prompts in the transcript of Codex as the message field', () => {
    const rows = ['› old prompt', '', '• old answer', '', ' ↑/↓ to scroll   pgup/pgdn to page   home/end to jump',
      ' q to quit   esc to edit prev']
    for (const cursor of [0, 2, 5]) {
      expect(read('codex', rows, undefined, { cursor })).toBeUndefined()
      expect(heldScreen('codex', { rows, cols: 80, cursor, plain: i => rows[i] })).toMatchObject({ kind: 'other', quit: true })
    }
    // Old messages that look like a list or an approval change nothing.
    const footer = rows.slice(-2)
    for (const old of [['› 1. Fix a', '  2. Fix b', ''], [rule, 'Do you want to proceed?', rule, '› yes', '']]) {
      const view = { rows: [...old, ...footer], cols: 80, cursor: 0, plain: (i: number) => [...old, ...footer][i] }
      expect(heldScreen('codex', view)).toMatchObject({ kind: 'other', quit: true })
      expect(remoteMenu('codex', view)).toBeUndefined()
    }
    // The shortcut help below the prompt is not the view.
    expect(read('codex', ['› ', '', '  esc esc to edit previous message   ctrl + t to view transcript'], undefined, { cursor: 0 })?.empty).toBe(true)
    // Some other view without known keys.
    expect(read('codex', ['› old prompt', '', '• old answer', '', '  footer'], undefined, { cursor: 2 })).toBeUndefined()
  })

  it('does not take ordinary words in a status line for keys of a form', () => {
    expect(read('claude-code', claude('', 'desc backend | dev', '⏸ plan mode on'))?.empty).toBe(true)
    expect(read('claude-code', claude('', 'Enter to select · Esc back'))).toBeUndefined()
  })

  it('is gone for a moment after an approval was reported, before its dialog is drawn', () => {
    const live = readInput('claude-code', { rows: claude(''), cols: 80, cursor: 1, plain: i => claude('')[i] })
    expect(beforeDialog(live, undefined, 9000)).toBe(live)
    expect(beforeDialog(live, 9000 - BLOCKED_FIELD_MS, 9000)).toBe(live)
    expect(beforeDialog(live, 8999, 9000)).toMatchObject({ input: 'wait', composer: undefined })
  })

  it('is absent below a dialog border even without any key hint', () => {
    expect(read('claude-code', [...claude(''), '▔'.repeat(30), '  Loading…'])).toBeUndefined()
  })

  it('accepts a field without its frame only while it is empty or shows our paste', () => {
    expect(read('claude-code', ['Output', '', '❯ ', '', '  some new footer'])?.empty).toBe(true)
    expect(read('claude-code', ['Output', '', '❯ hello', '', '  footer'])).toBeUndefined()
    expect(read('claude-code', ['Output', '', '❯ hello', '', '  footer'], 'hello')).toMatchObject({ empty: false })
    expect(read('claude-code', ['Pick', '❯ 1. Yes', '  2. No'], '1. Yes\r2. No')).toBeUndefined()
  })

  it('knows its paste when the CLI wraps, collapses, scrolls or repaints it, and nothing else', () => {
    const holds = (text: string, body: string) => holdsPaste({ empty: !text.trim(), text }, body)
    const long = Array.from({ length: 40 }, (_, i) => 'line ' + i).join('\r')
    for (const [text, body] of [
      [' one\n  two', 'one\r\rtwo'], ['[Pasted text #1 +39 lines]', long], [' [Pasted text #12]', 'x '.repeat(900)],
      ['[Pasted Content 1800 chars]', long], [' [Pasted te\n  xt #1 +39 lines]', long], ['line 38\n  line 39', long],
      ['look at [Image #1]', 'look at "C:\\tmp\\a b.png"'], [' 👍', '👍👍'], ['a    b', 'a\tb'], [' ⟨ESC⟩ x', '⟨ESC⟩ x'],
    ]) expect(holds(text, body), text).toBe(true)
    for (const [text, body] of [
      ['', 'one'], ['line 0\n  line 1', long], ['someone else', 'one'], ['on', 'one two'], ['mine [Pasted text #1]', long],
    ]) expect(holds(text, body), text).toBe(false)
  })
})

// terminalDrawn in terminal-registry.ts relies on this order.
it('an empty write calls back only after all earlier output is parsed', async () => {
  const term = new Terminal({ cols: 20, rows: 4, allowProposedApi: true })
  term.write('first ')
  term.write('second')
  await new Promise<void>(resolve => { term.write('', resolve) })
  expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe('first second')
  term.dispose()
})

describe('CLI queues in a narrow pane', () => {
  it('only treats Claude’s dim prompt as a queue, including wrapped instructions', () => {
    const rows = ['❯ Follow up', '  ⎿  Queued · ctrl+x ctrl+s', '     to send now', '', '✶ Working…', '',
      rule, '❯ Press up to edit queued', '  messages', rule, '  ⏵⏵ auto mode on']
    const screen = { rows, cursor: 7, cols: 28, plain: (i: number) => i === 7 ? '❯' : i === 8 ? '' : rows[i] }
    expect(readInput('claude-code', screen).queue?.shortcut).toBe('claude')
    expect(readInput('claude-code', { ...screen, plain: i => rows[i] }).queue).toBeUndefined()
    rows.push('Enter to confirm · Esc to cancel')
    expect(readInput('claude-code', screen).queue).toBeUndefined()
  })

  it('recognises the single spacer below an 80-column Codex queue but rejects extra content or a partial hint', () => {
    const queue = ['• Messages to be submitted after next tool call (press esc to interrupt and send',
      '  immediately)', '  ↳ A correction.']
    const prompt = ['─'.repeat(80), '› Explain this codebase', '─'.repeat(80), status]
    expect(codex([...queue, '', ...prompt]).queue).toMatchObject({ shortcut: 'codex', count: 1 })
    for (const extra of [['', ''], ['  unrelated text'], ['• An intervening answer'], ['  1. Yes']])
      expect(codex([...queue, ...extra, ...prompt]).queue).toBeUndefined()
    expect(codex([...queue.slice(1), '', ...prompt]).queue).toBeUndefined()
    expect(codex([queue[0] + '…', queue[2], '', ...prompt]).queue).toBeUndefined()
  })

  it('accepts Codex’s exact interruption hint and never a quoted example above another turn', () => {
    const rows = ['• Messages to be submitted', '  after next tool call', '  (press esc to interrupt',
      '  and send immediately)', '  ↳ First', '  ↳ Second', rule, '›', rule, status]
    expect(codex(rows).queue).toMatchObject({ shortcut: 'codex', count: 2 })
    rows.splice(6, 0, '• Output after the example')
    expect(codex(rows).queue).toBeUndefined()
  })
})

it('recognizes Claude scheduled retry across terminal widths with compact status', () => {
  const footer = ['⚠ Usage limit reached · limit resets 4:20pm',
    'Continuing automatically at 4:20pm · esc to cancel · /usage-credits to continue now',
    'mcp ✓ | Opus 5.6 (1M context) ctx 220k/1.0M 22%']
  for (let width = 20; width <= 120; width++) {
    const wrap = (row: string) => row.match(new RegExp('.{1,' + width + '}', 'gu'))!
    const rows = [rule, '❯ ', rule, ...footer.flatMap(wrap)]
    const live = { rows, cursor: 1, cols: width, plain: (i: number) => rows[i] }
    expect(readInput('claude-code', live).input, String(width)).toBe('message')
    expect(readInput('claude-code', { ...live, rows: [...rows, ...wrap('Enter to confirm · Esc to cancel')] }).composer).toBeUndefined()
  }
})

it('distinguishes Claude scheduled retry from a menu only inside a verified composer', () => {
  const footer = ['⚠ Usage limit reached · limit resets 1am', 'Continuing automatically at 1am · esc',
    'to cancel · /usage-credits to continue', 'now']
  const rows = ['─── ↑ 9 more  Earlier work… ─', '  still a draft', rule, ...footer]
  const screen = (rows: string[]) => ({ rows, plain: (i: number) => rows[i], cols: 44, cursor: 1 })
  expect(readInput('claude-code', screen(rows)).composer?.empty).toBe(false)
  expect(heldScreen('claude-code', screen(rows))).toBeUndefined()
  expect(remoteMenu('claude-code', screen(rows))).toBeUndefined()
  for (const meter of ['5h ████ 100% 1h 2m | 7d ███░ 91% 5d 5h', '7d ███░ 91% now left']) {
    expect(readInput('claude-code', screen([...rows, meter])).composer?.empty).toBe(false)
  }
  expect(readInput('claude-code', screen([rule, '❯ ', rule, ...footer])).composer?.empty).toBe(true)
  const status = ['5h ████████ 100% 3h 40m left', '7d ████████ 99% 5d 1h left',
    'Opus 5.6 low ██░░░░░░ 240.8k/1.0M ($4.24)', '\u2800']
  for (const extra of [status, ['5h ████ 100%', '1h 2m left |', '7d ███░ 91%'],
    ['in ████████ 125k | out ████████ 13k', 'tools ████████ 11k', '■ cached 80% ■ written 20%'],
    ['Sonnet 5.5 ctx 20k/1.0M 2% | mcp ✓'], [...status,
    'cache 90% (warm 4m left) | agents 0'],
    // 44 columns, as Claude cut them on a phone.
    ['  5h ████████ 100% 1h 28m left', '  7d █████░░░ 62% 4d 9h left', '  Opus 5.6 low █░░░░░░░ 167.8k/1.0M ($3.2…',
      '  cache 93% (cold)', '  agents 12 (109 total, 115.9M, $1174.11…'], ['Opus 5.6 low █░░░░░░░ 16…', 'agents 3 (9 to…'], ['cache 91% (warm 4m) | agents 2 (≈15k, ≈$0.32)']]) {
    const live = screen([rule, '❯ ', rule, ...footer, ...extra])
    expect(readInput('claude-code', live).input).toBe('message')
    expect(heldScreen('claude-code', live)).toBeUndefined()
    expect(remoteMenu('claude-code', live)).toBeUndefined()
  }
  for (const control of ['Enter to confirm', '❯ 1. Yes', '2. No', 'Opus 5.6 low Enter to select', 'Opus 5.6 low █░ 1k Enter to select…', 'agents 1 (Yes…']) {
    const live = screen([rule, '❯ ', rule, ...footer, ...status, control])
    expect(readInput('claude-code', live).composer).toBeUndefined()
  }
  const timer = [rule, '❯ ', rule, '⚠ Usage limit reached · limit resets Jan 2, 13:15',
    'Continuing automatically at Jan 2,', '13:15 · esc to cancel', '5h ████ 100% | ⎇ work/fix-12 | mcp ✓']
  const mode = ['⏵⏵ auto mode on (shift+tab to cycle)', '· ← for agents']
  for (const extra of [[], mode, ['⏸ manual mode on · ? for shortcuts · ← 2 agents']]) {
    const live = screen([...timer, ...extra])
    expect(readInput('claude-code', live).input).toBe('message')
    expect(detectorMessageField('claude-code', live)).toBe(true)
    expect(heldScreen('claude-code', live)).toBeUndefined()
  }
  for (const other of [
    timer.map(row => row.replace('at Jan 2', 'at Jan 3')),
    timer.map(row => row.replace('13:15', '24:00')),
    [...timer, 'Enter to confirm'],
    [...timer, '⎇ work/fix-12 Enter to confirm'],
    [...timer, '⎇ work/fix-12', '❯ 1. Yes'],
    [...timer, '⎇'],
    [...timer, ...mode, '· esc to interrupt'],
    [...timer, ...mode, 'Enter to confirm · Esc to cancel'],
    [...timer.slice(0, -1), '· /usage-credits to']
  ]) expect(readInput('claude-code', screen(other)).composer).toBeUndefined()
  for (const other of [footer, [rule, '❯ Switch account', '  ❯ 1. Yes', '  2. No', rule, ...footer],
    [...rows, 'Enter to confirm'], [...rows, '  1. Yes'],
    rows.map(row => row.replace('at 1am', 'at 2am')), [rule, '❯ 1. Allow', rule, ...footer]]) {
    expect(readInput('claude-code', screen(other)).composer).toBeUndefined()
  }
  expect(readInput('codex', screen(rows)).composer).toBeUndefined()
})
