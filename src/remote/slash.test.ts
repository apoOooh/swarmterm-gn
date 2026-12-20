import { expect, test } from 'vitest'
import { parseSlash, slashOptions } from './slash'

test('slash grammar maps only exact commands to the appropriate provider', () => {
  for (const agent of ['codex', 'claude-code']) {
    for (const option of slashOptions(agent, '/')) {
      const text = option.command.replace('<objective>', 'finish tests 🎯')
      expect(parseSlash(agent, text)).toEqual(option)
    }
    expect(parseSlash(agent, '/goal clear')?.confirm).toBeTruthy()
    for (const bad of [undefined, 1, '', '/goal ', '/goal  clear', '/goal CLEAR', '/goal edit', '/goal cancel',
      '/goal off', '/goal stop', '/goal none', '/goal reset', '/goal <objective>', '/goal /permissions',
      '/goal !cmd', '/goal finish\n', '/goal a\tb', '/goal a\x1b[201~', '/goal \u202e', '/goal a\u2028b',
      '/goal a\u0085b', '/goal a\ud800', '/goal ' + 'x'.repeat(1000), ' /goal', '/clear', '/persistence',
      '/persistent yes', '/compact now']) expect(parseSlash(agent, bad)).toBeUndefined()
  }
  expect(slashOptions('shell', '/')).toEqual([])
  expect(slashOptions('codex', '/persistence').map(o => o.command)).toEqual(['/persistent'])
  expect(parseSlash('codex', '/goal')?.confirm).toBeTruthy()
  expect(parseSlash('claude-code', '/goal')?.confirm).toBeUndefined()
  for (const text of ['/persistent', '/goal pause', '/goal resume', '/compact', '/diff'])
    expect(parseSlash('claude-code', text)).toBeUndefined()
  for (const text of ['/context', '/cost']) expect(parseSlash('codex', text)).toBeUndefined()
})
