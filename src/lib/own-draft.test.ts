import { expect, it } from 'vitest'
import { noteOwnDraft, ownDraft } from './own-draft'

it('is ours only until the first input or a new process', () => {
  const draft = { spawnId: 's', revision: 3, body: 'notice' }
  expect(ownDraft('t', 's', 3)).toBeUndefined()
  noteOwnDraft('t', draft)
  expect(ownDraft('t', 's', 3)).toBe('notice')
  expect(ownDraft('t', 's', 4)).toBeUndefined()
  // The user's edit stays the user's, whatever the counters say later.
  expect(ownDraft('t', 's', 3)).toBeUndefined()
  noteOwnDraft('t', draft)
  expect(ownDraft('t', 'other', 3)).toBeUndefined()
})
