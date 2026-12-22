import { expect, test } from 'vitest'
import { argumentOptions, parseSlash, slashOptions } from './slash'

const agents = ['codex', 'claude-code'] as const

test('slash grammar passes any one-line command and refuses everything else', () => {
  for (const agent of agents) {
    for (const { command } of slashOptions(agent, '/')) {
      const text = command.replace('<objective>', 'finish tests')
      expect(parseSlash(agent, text)?.text).toBe(text)
    }
    for (const text of ['/model opus', '/my-plugin:deploy now', '/unknown', '/effort high', '/größe', '/mcp__srv__x a'])
      expect(parseSlash(agent, text)).toEqual({ text })
    for (const text of ['', '/', 'model', ' /model', '/model ', '/model\n', '/a\nb', '/a\x1b[A', '/a\u202eb', '//x', '/-x',
      '/../x', '/a/b', '/goal <objective>', '/a ' + 'x'.repeat(1000), undefined, 5])
      expect(parseSlash(agent, text)).toBeUndefined()
  }
  expect(parseSlash('terminal', '/model')).toBeUndefined()
})

test('slash asks before leaving a conversation, exiting, signing out or loosening permissions', () => {
  for (const agent of agents) {
    for (const text of ['/clear', '/reset', '/new', '/resume', '/exit', '/quit', '/logout', '/login', '/delete', '/archive',
      '/permissions', '/allowed-tools', '/add-dir ..', '/CLEAR', '/plugin:clear', '/clear now', '/goal clear',
      '/config permissions.defaultMode=bypassPermissions', '/config defaultMode=acceptEdits', '/config defaultMode=auto'])
      expect(parseSlash(agent, text)?.confirm, text).toBeTruthy()
    for (const text of ['/config', '/compact', '/goal clear the backlog', '/model'])
      expect(parseSlash(agent, text)?.confirm, text).toBeUndefined()
  }
  for (const text of ['/goal', '/persistent', '/persistence']) expect(parseSlash('codex', text)?.confirm).toBeTruthy()
  expect(parseSlash('claude-code', '/goal')?.confirm).toBeUndefined()
})

test('slash search prefers what the CLI reported, by name before description', () => {
  const reported = [
    { command: '/deploy', hint: 'Ship the model', aliases: ['/ship'] }, { command: '/model', hint: 'From the CLI' },
  ]
  const names = (search: string) => slashOptions('claude-code', search, reported).map(o => o.command)
  expect(names('/')).toContain('/permissions')
  expect(names('/').slice(0, 2)).toEqual(['/deploy', '/model'])
  expect(names('/').filter(name => name === '/model')).toHaveLength(1)
  expect(slashOptions('codex', '/twin', [{ command: '$twin', hint: 'a' }, { command: '$twin', hint: 'b' }])).toHaveLength(1)
  expect(names('/model')).toEqual(['/model', '/deploy', '/effort', '/status'])
  expect(names('/SHIP')[0]).toBe('/deploy')
  expect(slashOptions('codex', '/rev', [{ command: '$review', hint: '' }]).map(o => o.command))
    .toEqual(['$review', '/review', '/approve'])
  expect(slashOptions('terminal', '/')).toEqual([])
})

test('slash offers reported values for model and effort', () => {
  const catalog = { commands: [], models: [
    { value: 'opus', name: 'Opus 5.6', efforts: ['low', 'high'] }, { value: 'haiku', name: 'Haiku 5.5', efforts: ['low'] },
  ] }
  const values = (draft: string) => argumentOptions(catalog, draft).map(o => o.command)
  expect(values('/model ')).toEqual(['/model opus', '/model haiku'])
  expect(values('/model 5.5')).toEqual(['/model haiku'])
  expect(values('/effort ')).toEqual(['/effort low', '/effort high'])
  expect(values('/model')).toEqual([])
  expect(argumentOptions(undefined, '/model ')).toEqual([])
})
