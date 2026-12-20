import { describe, expect, it } from 'vitest'
import { Terminal } from '@xterm/headless'
import { draftRow } from './prompt-draft'
import { canReadBack, remoteInput } from './remote-input'

const rule = '────────────────────────────'
const placeholder = 'Type your answer (optional)'
const question = 'Question 1/1 (1 unanswered)'
const submit = 'enter to submit answer | esc to interrupt'
const freeform = [question, 'Share details.', '', '  › ' + placeholder, '', '', submit]
const status = '  gpt-5.5 high · 58% context left · dev · 5h 37% · weekly 59%'

function codex(rows: string[], expected?: string, cursor = rows.map(row => /^\s*[›»]/.test(row)).lastIndexOf(true)) {
  const plain = (i: number) => rows[i].replace(' ' + placeholder, '').replace(' Explain this codebase', '')
  return remoteInput('codex', { rows, plain, cursor, cols: 100 }, expected)
}

describe('remote blocked input', () => {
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
    expect(check(rows.slice(0, -1)).input).toBe('wait')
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

  it('allows wrapped and Detailed Claude status rows but refuses embedded menu controls', () => {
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
      for (const extra of [['ent', 'er to confirm'], ['1. Yes', '2. No'], ['❯ Allow'], ['esc to close'], ['unknown']])
        expect(check([...extra, ...status], text).input).toBe('wait')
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
      const plain = (i: number) => draftRow(buffer.getLine(i)!, buffer.getNullCell()).text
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
        const plain = (i: number) => draftRow(buffer.getLine(i)!, buffer.getNullCell()).text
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
