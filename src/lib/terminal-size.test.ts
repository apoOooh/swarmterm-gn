import { describe, expect, it } from 'vitest'
import { Terminal } from '@xterm/headless'
import { evaluateManifest } from './agent-state/engine'
import { claudeCodeManifest } from './agent-state/manifests/claude-code'
import { draftRow } from './prompt-draft'
import { canReadBack, heldScreen, holdsPaste, remoteInput, type RemoteScreen } from './remote-input'
import { MIN_AGENT_COLS, MIN_AGENT_ROWS, terminalSize } from './terminal-size'

describe('terminalSize', () => {
  const current = { cols: 80, rows: 24 }

  it('follows the pane, but never below the minimum of an agent', () => {
    expect(terminalSize({ cols: 120, rows: 40 }, current, 'claude-code')).toEqual({ cols: 120, rows: 40 })
    expect(terminalSize({ cols: 2, rows: 40 }, current, 'claude-code')).toEqual({ cols: MIN_AGENT_COLS, rows: 40 })
    expect(terminalSize({ cols: 120, rows: 1 }, current, 'codex')).toEqual({ cols: 120, rows: MIN_AGENT_ROWS })
  })

  it('raises a size taken over from a surviving pty without a layout', () => {
    for (const fit of [undefined, { cols: NaN, rows: NaN }]) {
      expect(terminalSize(fit, { cols: 2, rows: 60 }, 'codex')).toEqual({ cols: MIN_AGENT_COLS, rows: 60 })
      expect(terminalSize(fit, current, 'codex')).toEqual(current)
    }
  })

  it('leaves shells at the size of the pane', () => {
    for (const agent of [undefined, 'terminal'])
      expect(terminalSize({ cols: 2, rows: 1 }, current, agent)).toEqual({ cols: 2, rows: 1 })
  })
})

/** Break at words like the CLIs do, with later rows indented. */
function wrap(text: string, cols: number, indent = '') {
  const rows = [/^ */.exec(text)![0]]
  for (const word of text.trimStart().split(' ')) {
    const row = rows[rows.length - 1]
    const next = row.trim() ? row + ' ' + word : row + word
    if (next.length <= cols) rows[rows.length - 1] = next
    else rows.push(indent + word)
  }
  return rows
}

/** Draw rows into a real terminal and read them like the registry does. */
async function draw(rows: string[], cols: number, lines: number, cursor: number, choice?: RemoteScreen['choice']) {
  const term = new Terminal({ allowProposedApi: true, cols, rows: lines })
  await new Promise<void>(resolve => term.write(rows.join('\r\n') + `\x1b[${cursor + 1};3H`, resolve))
  const buffer = term.buffer.active
  const line = (i: number) => buffer.getLine(buffer.baseY + i)!
  return {
    rows: Array.from({ length: lines }, (_, i) => line(i).translateToString(true)), cols, cursor, choice,
    plain: (i: number) => draftRow(line(i), buffer.getNullCell(), term.cols).text,
  } satisfies RemoteScreen
}

const MESSAGE = 'Please run the remote tests again and then tell me which of them fail, with the reason for every single one.'
const cycle = '(shift+tab to cycle)'
const CLAUDE_FOOTERS = [
  '? for shortcuts', '⏸ manual mode on · ? for shortcuts · ← 5 agents', '⏸ plan mode on ' + cycle + ' · esc to interrupt',
  '⏵⏵ accept edits on ' + cycle + ' · ← 5 agents', '⏵⏵ auto mode on ' + cycle + ' · 1 shell · ↓ to manage',
  '⏵⏵ bypass permissions on ' + cycle + ' · esc to interrupt',
]
const CODEX_FOOTERS = ['? for shortcuts    95% context left', 'GPT-6-Sol default · Context 100% left', 'GPT-6-Sol default fast · ~\\work']

function claude(text: string, footer: string, cols: number) {
  const rule = '─'.repeat(cols)
  return [rule, ...wrap('❯\u00a0' + text, cols, '  '), rule, ...wrap('  ' + footer, cols, '  ')]
}
function codex(text: string, footer: string, cols: number) {
  return ['', ...wrap('› ' + text, cols, '  '), '', '  ' + footer]
}
function codexQuestion(text: string, cols: number) {
  return ['  Question 1/1 (1 unanswered)', '  Which part comes first?', '', '  › ' + text, '',
    ...wrap('  enter to submit answer | esc to interrupt', cols, '  ')]
}

describe('agents at the minimum size', () => {
  const cols = MIN_AGENT_COLS

  it('shows an empty field and reads a message back in every Claude mode', async () => {
    for (const footer of CLAUDE_FOOTERS) {
      const empty = remoteInput('claude-code', await draw(claude('', footer, cols), cols, MIN_AGENT_ROWS, 1))
      expect(empty, footer).toMatchObject({ input: 'message', composer: { empty: true } })
      const rows = claude(MESSAGE, footer, cols)
      expect(rows.length).toBeLessThanOrEqual(MIN_AGENT_ROWS)
      const filled = remoteInput('claude-code', await draw(rows, cols, MIN_AGENT_ROWS, 1), MESSAGE)
      expect(filled, footer).toMatchObject({ input: 'message', context: empty.context })
      expect(holdsPaste(filled.composer!, MESSAGE), footer).toBe(true)
      expect(canReadBack(empty, MESSAGE)).toBe(true)
    }
  })

  it('shows an empty field and reads a message back with every Codex status line', async () => {
    for (const footer of CODEX_FOOTERS) {
      const empty = remoteInput('codex', await draw(codex('', footer, cols), cols, MIN_AGENT_ROWS, 1))
      expect(empty, footer).toMatchObject({ input: 'message', composer: { empty: true } })
      const rows = codex(MESSAGE, footer, cols)
      const filled = remoteInput('codex', await draw(rows, cols, MIN_AGENT_ROWS, rows.length - 3), MESSAGE)
      expect(filled, footer).toMatchObject({ input: 'message', context: empty.context })
      expect(holdsPaste(filled.composer!, MESSAGE), footer).toBe(true)
    }
  })

  it('recognises the questions of both, also with the wrapped footer of Claude', async () => {
    const answer = 'Type your answer (optional)'
    const screen = await draw(codexQuestion('\x1b[2m' + answer + '\x1b[0m', cols), cols, MIN_AGENT_ROWS, 3)
    expect(remoteInput('codex', screen)).toMatchObject({ input: 'answer', steps: 0 })
    for (const footer of ['Enter to select · ↑/↓ to navigate · Esc to cancel', 'Enter to select · Tab/Arrow keys to navigate · Esc to cancel']) {
      const dialog = (text: string) => ['─'.repeat(cols), ' ☐ Auth', 'Which approach?', '  1. JWT', '  2. Session', '❯ 3. ' + text,
        '─'.repeat(cols), '  4. Chat about this', ...wrap(footer, cols)]
      expect(wrap(footer, cols)).toHaveLength(2)
      const choice = [{ options: 2, multiSelect: false }]
      const empty = remoteInput('claude-code', await draw(dialog('Type something.'), cols, 12, 5, choice))
      expect(empty, footer).toMatchObject({ input: 'answer', steps: 0 })
      // The detector ends the question as soon as it reads the pane as idle.
      for (const text of [dialog('Type something.'), dialog('Type something.').map(row => ' ' + row)])
        expect(evaluateManifest(claudeCodeManifest, { screen: text.join('\n'), oscTitle: '', oscProgress: '' }).state).toBe('blocked')
      expect(remoteInput('claude-code', await draw(dialog('both'), cols, 12, 5, choice), 'both')).toEqual(empty)
    }
  })

  it('names approvals and menus', async () => {
    const approval = ['─'.repeat(cols), 'Bash command', 'Do you want to proceed?', '❯ 1. Yes', '  2. No',
      ...wrap('Esc to cancel · Tab to amend · ctrl+e to explain', cols)]
    expect(heldScreen('claude-code', await draw(approval, cols, MIN_AGENT_ROWS, 3))?.kind).toBe('request')
    const menu = ['▔'.repeat(cols), '  Select model', '❯ 1. Opus', '  2. Haiku',
      ...wrap('↑/↓ to navigate · s to use this session only · enter to save · esc to cancel', cols)]
    expect(heldScreen('claude-code', await draw(menu, cols, MIN_AGENT_ROWS, 2))?.kind).toBe('dialog')
  })

  it('reads a wrapped Codex footer after resizing but refuses one with a missing line', async () => {
    const narrow = await draw(codexQuestion('\x1b[2mType your answer (optional)\x1b[0m', cols - 2), cols - 2, MIN_AGENT_ROWS, 3)
    expect(remoteInput('codex', narrow).input).toBe('answer')
    narrow.rows[6] = ''
    expect(remoteInput('codex', narrow).input).toBe('wait')
  })
})
