import { describe, expect, it } from 'vitest'
import { draftIdentity, drafts, initialDrafts } from '../../remote/web/drafts'
import type { Workspace } from './protocol'

const inventory = (generation: string): Workspace[] => [{
  id: 'w', name: 'Workspace', saved: false,
  panes: [{ id: 'p', generation, name: 'Pane', agent: 'codex', status: 'idle', history: true }],
}]
const origin = draftIdentity('w/p', 'first')
const edit = { type: 'edit', origin, text: 'Original' } as const
const written = drafts(initialDrafts, edit)

describe('mobile drafts', () => {
  it('keeps unsent edits across an unchanged inventory and parks them even when disconnected', () => {
    // A disconnect clears the directory, but is not an authoritative inventory.
    const edited = drafts(written, { ...edit, text: 'Last edit' })
    const parked = drafts(edited, { type: 'navigate' })
    const online = drafts(parked, { type: 'inventory', rows: inventory('first') })
    expect(online.active.text).toBe('')
    const restored = drafts(online, { type: 'navigate', destination: origin })
    expect(restored.active.text).toBe('Last edit')
    expect(restored.previous).toEqual([])
    expect(drafts(restored, { type: 'inventory', rows: inventory('first') })).toEqual(restored)
  })

  it('isolates workspaces and restores only the selected draft', () => {
    const other = draftIdentity('other/p', 'first')
    const away = drafts(written, { type: 'navigate', destination: other })
    expect(away.active.text).toBe('')
    const both = drafts(away, { ...edit, origin: other, text: 'Other' })
    const back = drafts(both, { type: 'navigate', destination: origin })
    expect(back.active.text).toBe('Original')
    expect(back.previous.map((d) => d.text)).toEqual(['Other'])
  })

  it('detaches parked drafts on replacement or removal and allows explicit discard', () => {
    for (const rows of [inventory('second'), []]) {
      const parked = drafts(written, { type: 'navigate' })
      const changed = drafts(parked, { type: 'inventory', rows })
      expect(changed.previous[0].origin).toBeUndefined()
      const back = drafts(changed, { type: 'navigate', destination: origin })
      expect(back.active.text).toBe('')
      expect(drafts(back, { type: 'discard', draft: back.previous[0] })).toEqual(initialDrafts)
    }
  })

  it('does not repopulate a discarded message when the PC replies late', () => {
    const id = Symbol()
    const pending = drafts(written, { type: 'send', id })
    const removed = drafts(pending, { type: 'inventory', rows: [] })
    const discarded = drafts(removed, { type: 'discard', draft: removed.previous[0] })
    expect(drafts(discarded, { type: 'result', id, ok: false })).toEqual(initialDrafts)
  })

  it.each([true, false])('applies delayed delivery only to the old generation (ok=%s)', (ok) => {
    const id = Symbol()
    const pending = drafts(written, { type: 'send', id })
    const changed = drafts(pending, { type: 'inventory', rows: inventory('second') })
    expect(changed.active.text).toBe('')
    const replacement = drafts(changed, { ...edit, origin: draftIdentity('w/p', 'second'), text: 'New' })
    const result = drafts(replacement, { type: 'result', id, ok })
    expect(result.active.text).toBe('New')
    expect(result.previous[0]).toMatchObject({ text: 'Original', status: ok ? 'sent' : 'unknown' })
  })

  it('retains unknown delivery and ignores an old acknowledgment after explicit retry', () => {
    const id = Symbol()
    const pending = drafts(written, { type: 'send', id })
    expect(drafts(pending, { ...edit, text: 'Changed' })).toEqual(pending)
    const unknown = drafts(pending, { type: 'result', id, ok: false })
    expect(unknown.active).toMatchObject({ status: 'unknown', text: 'Original' })
    const retry = Symbol()
    const retrying = drafts(unknown, { type: 'send', id: retry })
    expect(drafts(retrying, { type: 'result', id, ok: true })).toEqual(retrying)
    expect(drafts(retrying, { type: 'result', id: retry, ok: true })).toEqual(initialDrafts)
  })
})
