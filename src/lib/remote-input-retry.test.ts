import { Terminal } from '@xterm/headless'
import { describe, expect, it } from 'vitest'
import { evaluateManifest } from './agent-state/engine'
import { claudeCodeManifest } from './agent-state/manifests/claude-code'
import { claudeRetryFooter, promptBoxBody } from './agent-state/regions'
import { beforeDialog, detectorMessageField, heldScreen, remoteInput, remoteMenu, type RemoteScreen } from './remote-input'
import { readRemoteScreen } from './terminal-screen'
import { poolBackgroundWork } from './subagent-count'

const agent = 'claude-code'
const banner = [
  '⚠ Usage limit reached · limit resets 9:50pm',
  'Continuing automatically at 9:50pm · esc to cancel · /usage-', 'credits to', 'continue now',
]
const meters = [
  '5h ████████ 100% 29m left | 7d █████░░░ 68% 5d 1h left',
  'Opus 5.6 medium ██░░░░░░ 273.8k/1.0M ($63.35) | cache 97% (warm 46m', 'left)',
  'agents 1 (31 total, 15.9M, $221.22)',
]
const tasks = '⏵⏵ auto mode on · 4 background tasks · ← 5 agents · ↓ to manage'
const helper = '○ Example-Dev-4 Opus 5.6 low ██░░░░░░ 252.8k/1.0M | completed'
const helpers = ['● main', helper, '2h21m', '    Polling example.log for benchmark rounds']
const footer = [...banner, ...meters, tasks]
const rule = '─'.repeat(70)
const box = [rule, '❯ ', rule]
const view = (rows: string[]): RemoteScreen => ({ rows, plain: i => rows[i], cols: 70, cursor: 1 })
const verdict = (rows: string[]) => evaluateManifest(claudeCodeManifest, {
  screen: rows.join('\n'), oscTitle: '', oscProgress: '',
})

function expectRetry(screen: RemoteScreen) {
  const field = remoteInput(agent, screen)
  expect(field).toMatchObject({ input: 'message', composer: { empty: true }, retry: true })
  expect(field.menu).toBeFalsy()
  expect(heldScreen(agent, screen)).toBeUndefined()
  expect(remoteMenu(agent, screen)).toBeUndefined()
  expect(detectorMessageField(agent, screen)).toBe(true)
  expect(verdict(screen.rows).state).not.toBe('blocked')
}

describe('Claude scheduled retry with background tasks', () => {
  it('distinguishes the task hint and the expanded helper list from a question', () => {
    for (const tail of [[tasks], [tasks, ...helpers], [tasks.replace('4 background tasks · ← 5 agents', '1 background task')]]) {
      const status = [...banner, ...meters, ...tail]
      expect(claudeRetryFooter(status)).toBe(true)
      expectRetry(view([...box, ...status]))
    }
    const expanded = [...helpers, helper.replace('completed', 'running'), '3m', '    Checking renderer output',
      helper.replace('completed', 'failed'), '52s']
    expectRetry(view([...box, ...footer, ...expanded]))
  })

  it('recognizes a clipped title after an old approval without losing the live composer', () => {
    const title = ' ' + 'Recent work '.repeat(5) + 'review… ─'
    const rows = ['Bash command', 'Do you want to proceed?', '1. Yes', '', title, '❯\u00a0', rule, ...footer, ...helpers]
    expect(promptBoxBody(rows.join('\n'))).toBe('❯\u00a0')
    expectRetry({ ...view(rows), cursor: 5 })
  })

  it('preserves physical wraps across narrow terminals, including the helper description', async () => {
    for (const cols of [20, 33, 44, 49, 56, 70, 91]) {
      const term = new Terminal({ allowProposedApi: true, cols, rows: 50 })
      try {
        const title = ' ' + 'x'.repeat(cols - 5) + '作 ─'
        const rows = [title, '❯ ', '─'.repeat(cols), ...footer, ...helpers]
        await new Promise<void>(resolve => term.write(rows.join('\r\n') + '\x1b[2;3H', resolve))
        const screen = readRemoteScreen(term)
        expectRetry(screen)
        expect(poolBackgroundWork({ screen: screen.rows.join('\n'), commands: '', now: 0,
          limited: true, retry: remoteInput(agent, screen).retry })).toContain('4backgroundtasks')
        if (cols === 20) {
          expect(remoteInput(agent, { ...screen, wrapped: undefined }).retry).toBeUndefined()
        }
      } finally { term.dispose() }
    }
  })

  it('never promotes a changed status, an ambiguous description or extra controls', () => {
    for (const tail of [
      [tasks.replace('↓ to manage', '↓ to select')],
      [tasks.replace('4 background', 'many background')],
      [tasks, ...helpers.slice(1)], [tasks, ...helpers.slice(0, 2)],
      [tasks, ...helpers.slice(0, -1), 'Unrelated output'],
      [tasks, ...helpers.slice(0, -1), '', '    Unrelated output'],
      [tasks, ...helpers.slice(0, -1), '    Press Enter to confirm'],
      [tasks, ...helpers.slice(0, -1), '    Continue with this choice'],
      [tasks, ...helpers.slice(0, -1), '    Waiting for your input'],
      [tasks, ...helpers.slice(0, -1), '    Use arrows to navigate'],
      [tasks, ...helpers.slice(0, -1), '    1. Yes'],
      [tasks, ...helpers.slice(0, -1), '    Do you trust this folder?'],
      [tasks, ...helpers.slice(0, -1), '    Enter to con', '    firm'],
      [tasks, ...helpers, '    Confirm'],
      [tasks, ...helpers, '❯ 1. Yes', '2. No'],
      [tasks, ...helpers, 'Enter to confirm · Esc to cancel'],
      [tasks, ...helpers, '    New text'],
    ]) {
      const screen = view([...box, ...banner, ...meters, ...tail])
      expect(remoteInput(agent, screen).composer, tail.join('\n')).toBeUndefined()
      expect(heldScreen(agent, screen)).toBeDefined()
    }
    const changed = [...box, ...footer, ...helpers].map(row => row.replace('esc to cancel', 'tab to continue'))
    expect(remoteInput(agent, view(changed)).composer).toBeUndefined()
    expect(heldScreen(agent, view(changed))).toBeDefined()
  })

  it('requires an empty message field, matching reset and no active question or queued draft', () => {
    const rows = [...box, ...footer, ...helpers]
    const inline = ['Run this tool?', '', '  ❯ 1. Yes', '    2. No', '', 'Enter to confirm · Esc to cancel', ...rows]
    expect(verdict(inline).state).toBe('blocked')
    expect(remoteInput(agent, view(inline)).menu).toBe(true)
    const queue = view(rows.map(r => r === '❯ ' ? '❯ Press up to edit queued messages' : r))
    for (const screen of [
      view(inline), view(footer), view(box), view([rule, '❯ draft', rule, ...footer, ...helpers]),
      view([rule, '! ', rule, ...footer]), view(rows.map(r => r.replace('at 9:50pm', 'at 9:55pm'))),
      { ...view(rows), choice: [{ options: 2, multiSelect: false }] },
      { ...queue, plain: (i: number) => i === 1 ? '❯ ' : queue.rows[i] },
      { ...view(rows), plain: (i: number) => i === 1 ? '' : rows[i] },
    ]) expect(remoteInput(agent, screen).retry).toBeUndefined()
    expect(beforeDialog(remoteInput(agent, view(rows)), 10, 11).retry).toBeUndefined()
  })
})
