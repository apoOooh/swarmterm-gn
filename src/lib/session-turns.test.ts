import { expect, it } from 'vitest'
import { clearSessionTurns, noteSessionReported, noteSessionTurn, pruneSessionTurns, sessionUnused } from './session-turns'

it('knows a session is unused only from its fresh start to its first turn', () => {
  expect(sessionUnused('t', 'p1', 's1')).toBe(false)
  noteSessionReported('t', 'p1', 's1', true)
  expect(sessionUnused('t', 'p1', 's1')).toBe(true)
  expect(sessionUnused('t', 'p2', 's1')).toBe(false)
  expect(sessionUnused('t', undefined, 's1')).toBe(false)
  expect(sessionUnused('t', 'p1', 's2')).toBe(false)
  noteSessionTurn('t')
  expect(sessionUnused('t', 'p1', 's1')).toBe(false)
  // /clear starts a conversation without a turn.
  noteSessionReported('t', 'p1', 's2', true)
  expect(sessionUnused('t', 'p1', 's2')).toBe(true)
  pruneSessionTurns((id) => id === 't')
  expect(sessionUnused('t', 'p1', 's2')).toBe(true)
  pruneSessionTurns(() => false)
  expect(sessionUnused('t', 'p1', 's2')).toBe(false)
  noteSessionReported('t', 'p1', 's2', true)
  clearSessionTurns()
  expect(sessionUnused('t', 'p1', 's2')).toBe(false)
})

it('takes no proof from /resume, a compaction or a prompt', () => {
  // First report this app sees, e.g. a compaction after a reattach.
  noteSessionReported('t', 'p1', 's1', false)
  expect(sessionUnused('t', 'p1', 's1')).toBe(false)
  // /resume inside a new pane, then back to the same id.
  noteSessionReported('t', 'p1', 's1', true)
  noteSessionReported('t', 'p1', 'old', false)
  expect(sessionUnused('t', 'p1', 'old')).toBe(false)
  expect(sessionUnused('t', 'p1', 's1')).toBe(false)
})
