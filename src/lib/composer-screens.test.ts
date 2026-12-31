import { describe, expect, it } from 'vitest'
import screens from './fixtures/composer-screens.json'
import { evaluateManifest } from './agent-state/engine'
import { claudeCodeManifest } from './agent-state/manifests/claude-code'
import { promptBoxHasDraft } from './prompt-draft'
import { heldScreen, holdsPaste, remoteInput, type RemoteScreen } from './remote-input'

// The message fields of Claude Code 2.1.355 and Codex 0.179 as they drew these
// texts in a real terminal of each size. Usage numbers and everything above
// the field are made up.
type Shot = { agent: string; cols: number; lines: number; body?: string; top: number; cursor: number; field: string[]; plain?: string[]; tail: string[] }
const shots = screens as Shot[]

function screen({ cols, lines, top, cursor, field, plain = field, tail }: Shot): RemoteScreen {
  const place = (rows: string[]) =>
    [...Array.from({ length: top }, (_, i) => i % 3 ? 'earlier output' : ''), ...rows, ...tail, ...Array(lines).fill('')].slice(0, lines)
  const visible = place(plain)
  return { rows: place(field), cols, cursor, plain: i => visible[i] ?? '' }
}
const name = ({ agent, cols, lines, body }: Shot) => `${agent} ${cols}x${lines} ${body ? body.length + ' ' + body.slice(0, 12) : 'empty'}`

describe('message fields drawn by the real CLIs', () => {
  it.each(shots.filter(s => !s.body).map(s => [name(s), s] as const))('sees the empty field: %s', (_, shot) => {
    const view = screen(shot)
    expect(remoteInput(shot.agent, view)).toMatchObject({ input: 'message', composer: { empty: true } })
    expect(heldScreen(shot.agent, view)).toBeUndefined()
  })

  it.each(shots.filter(s => s.body).map(s => [name(s), s] as const))('proves the paste and offers it as a leftover: %s', (_, shot) => {
    const view = screen(shot)
    const own = remoteInput(shot.agent, view, shot.body).composer
    expect(own).toMatchObject({ empty: false })
    expect(holdsPaste(own!, shot.body!)).toBe(true)
    const known = remoteInput(shot.agent, view)
    expect((known.composer ?? known.list)?.empty).toBe(false)
    if (known.composer) expect(heldScreen(shot.agent, view)).toBeUndefined()
    // Only a paste that the CLI collapsed is not compared word by word.
    if (!/\[Pasted/.test(shot.field.join(''))) {
      const other = remoteInput(shot.agent, view, shot.body + ' and more').composer
      expect(other && holdsPaste(other, shot.body + ' and more')).toBeFalsy()
    }
  })

  const scrolled = shots.filter(s => / ↑ \d+ more /.test(s.field[0]))
  it('covers scrolled drafts and a pane that ends inside the field', () => {
    expect(scrolled.length).toBeGreaterThan(4)
    expect(scrolled.some(s => !s.tail.length && s.top + s.field.length === s.lines && !/^─/.test(s.field.at(-1)!))).toBe(true)
  })

  it('reads an idle agent and a draft from a scrolled field', () => {
    for (const shot of scrolled.filter(s => /^─/.test(s.field.at(-1)!))) {
      const text = ['Do you want to run it? Yes.', ...screen(shot).rows].join('\n')
      expect(evaluateManifest(claudeCodeManifest, { screen: text, oscTitle: '', oscProgress: '' }).state).toBe('idle')
      expect(promptBoxHasDraft(text)).toBe(true)
      expect(evaluateManifest(claudeCodeManifest, { screen: text + '\nEsc to cancel', oscTitle: '', oscProgress: '' }).ruleId)
        .not.toBe('scrolled_prompt_box')
    }
  })
})

describe('scrolled Claude fields', () => {
  const up = '─── ↑ 4 more ' + '─'.repeat(31)
  const down = '─── ↓ 6 more ' + '─'.repeat(31)
  const rule = '─'.repeat(44)
  const read = (rows: string[], cursor = 1, pasted?: string) =>
    remoteInput('claude-code', { rows, cols: 44, cursor, plain: i => rows[i] ?? '' }, pasted)
  const status = ['  5h ████░░░░ 50%', '  ⏵⏵ auto mode on (shift+tab to cycle)']

  it('keeps the first letters of its first visible row and every label', () => {
    expect(read([up, '  share some code', '', '  there.', rule, ...status], 3).composer)
      .toEqual({ empty: false, scrolled: true, text: '  share some code\n\n  there.' })
    expect(read([up, '  share some code', down, ...status]).composer).toMatchObject({ empty: false })
    expect(read([rule, '❯ first words', '  and more', down, ...status]).composer).toMatchObject({ empty: false })
  })

  it('never takes a list, a form or somebody else’s text for the field', () => {
    for (const rows of [
      [up, '  1. Accept', '❯ 2. Cancel', rule, ...status],
      [up, '  1. Accept', '  ❯ 2. Cancel', rule, ...status],
      [up, '  Accept', rule, '  Enter to select · Esc to cancel'],
      [up, 'output at the edge', rule, ...status],
      [up, '  Accept', '❯ 2. Cancel'],
      [rule, '❯ 1. Yes', '  2. No'],
      [rule, ' ❯ Yes', '   No'],
    ]) expect(read(rows, 1).composer, rows.join('|')).toBeUndefined()
    // Without its lower rule only the CLI's cursor shows that it is the field.
    expect(read(['x', up, '  some words', '  more words'], 0).composer).toBeUndefined()
    expect(read(['x', up, '  some words', '  more words'], 3).composer).toMatchObject({ empty: false })
    expect(read([rule, '❯ some words', '  more words'], 2).composer).toMatchObject({ empty: false })
  })

  it('proves only the end of the paste', () => {
    const rows = [up, '  share some code', '  there.', rule, ...status]
    const proven = (body: string) => holdsPaste(read(rows, 2, body).composer!, body)
    expect(proven('I think they share some code there.')).toBe(true)
    expect(proven('I think they share some code there. Right?')).toBe(false)
    expect(proven('share other code there.')).toBe(false)
  })
})
