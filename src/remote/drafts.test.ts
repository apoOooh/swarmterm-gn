import { describe, expect, it } from 'vitest'
import { canRelease, draftIdentity, drafts, initialDrafts } from '../../remote/web/drafts'
import { leftOnPc, notSent, type Workspace } from './protocol'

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

describe('mobile refused drafts', () => {
  const id = Symbol()
  const pending = drafts(written, { type: 'send', id })

  it('keeps a definitely unsent message as an ordinary draft, also after its pane changed', () => {
    const refused = { type: 'result', id, ok: false, unsent: true } as const
    expect(drafts(pending, refused).active).toMatchObject({ text: 'Original', status: 'draft' })
    const moved = drafts(pending, { type: 'inventory', rows: inventory('second') })
    expect(drafts(moved, refused).previous).toMatchObject([{ text: 'Original', from: origin, status: 'unsent' }])
  })

  it('drops the copy once the text left on the PC was sent, and keeps it when it was cleared', () => {
    const left = drafts(pending, { type: 'result', id, ok: false, unsent: true, left: true })
    expect(left.active).toMatchObject({ text: 'Original', status: 'draft', left: true })
    expect(drafts(left, { type: 'leftover', origin, result: 'sent' })).toEqual(initialDrafts)
    const cleared = drafts(left, { type: 'leftover', origin, result: 'kept' })
    expect(cleared.active).toMatchObject({ text: 'Original', status: 'draft' })
    expect(drafts(cleared, { type: 'leftover', origin, result: 'sent' }).active.text).toBe('Original')
    expect(drafts(left, { type: 'leftover', origin, result: 'unknown' }).active).toMatchObject({ text: 'Original', status: 'unknown' })
    // Another pane, or an edit since then, is another message.
    expect(drafts(left, { type: 'leftover', origin: 'other', result: 'sent' })).toEqual(left)
    const edited = drafts(left, { ...edit, text: 'Original and more' })
    expect(drafts(edited, { type: 'leftover', origin, result: 'sent' })).toEqual(edited)
  })

  it('reads the PC’s fixed answers', () => {
    expect(['Not sent. A menu', 'No text sent. The', 'Enter was not sent. Your', 'Nothing changed. The'].map(notSent)).toEqual([true, true, true, true])
    expect(['Delivery uncertain.', 'Action unavailable.', undefined].map(notSent)).toEqual([false, false, false])
    expect(['Enter was not accepted.', 'Not sent.'].map(leftOnPc)).toEqual([true, false])
  })
})

describe('mobile waiting drafts', () => {
  const first = Symbol()
  const pending = drafts(written, { type: 'send', id: first })
  const waiting = { key: 1, agent: 'codex', action: 'choice' }
  const ack = { type: 'result', id: first, ok: true, waiting } as const
  const held = drafts(pending, ack)
  const newer = drafts(held, { ...edit, text: 'Different draft' })

  it('only holds on a matching acknowledgement and only releases to a fresh ordinary prompt', () => {
    expect(drafts(pending, { ...ack, id: Symbol() })).toEqual(pending)
    expect(drafts(pending, { ...ack, ok: false }).waiting).toEqual([])
    expect(drafts(held, ack)).toEqual(held)
    expect(held.active.text).toBe('')
    const [item] = held.waiting
    expect(item.text).toBe('Original')
    const [w] = inventory('first')
    const [p] = w.panes
    expect(canRelease(item, w, p)).toBe(true)
    expect(canRelease(item, w, { ...p, status: 'working', action: 'task' })).toBe(true)
    const blocked = { ...p, status: 'blocked', action: 'next' }
    expect(canRelease(item, w, { ...blocked, input: 'message' })).toBe(false)
    for (const pane of [
      { ...p, status: 'unknown' }, { ...p, status: 'working' }, { ...p, question: 'Stale?' },
      { ...p, generation: 'new' }, { ...p, agent: 'claude-code' }, { ...p, id: 'other' },
      blocked, { ...blocked, input: 'answer' as const }, { ...blocked, input: 'wait' as const },
      { ...blocked, input: 'message' as const, action: 'choice' },
      { ...p, menu: { id: 'm', view: 'v', held: 'dialog' as const } }, { ...p, draft: { id: 'left' } },
    ]) expect(canRelease(item, w, pane)).toBe(false)
    expect(canRelease(item, { ...w, saved: true }, p)).toBe(false)
    expect(canRelease(item, { ...w, id: 'other' }, p)).toBe(false)
  })

  it('disarms all waiting messages after a failed manual send while preserving both copies', () => {
    const id = Symbol()
    const manual = drafts(newer, { type: 'send', id })
    expect(drafts(manual, { type: 'result', id: Symbol(), ok: false })).toEqual(manual)
    const failed = drafts(manual, { type: 'result', id, ok: false })
    expect(failed.active).toMatchObject({ text: 'Different draft', status: 'unknown' })
    expect(failed.waiting).toEqual([])
    expect(failed.previous).toEqual([{ text: 'Original', from: origin, status: 'unsent' }])
    expect(drafts(failed, { type: 'inventory', rows: inventory('first') })).toEqual(failed)
    // A refusal proves nothing was typed: the others may go on waiting.
    const refused = drafts(manual, { type: 'result', id, ok: false, unsent: true })
    expect(refused).toMatchObject({ active: { text: 'Different draft', status: 'draft' }, waiting: held.waiting })
    expect(drafts(manual, { type: 'result', id, ok: false, unsent: true, left: true }).waiting).toEqual([])
  })

  it('keeps the quote when a message is held after its pane has changed', () => {
    const send = Symbol()
    const actions: Parameters<typeof drafts>[1][] = [
      { type: 'quote', origin, quote: '> Quoted\n' }, { type: 'edit', origin, text: 'Reply' }, { type: 'send', id: send },
      { type: 'inventory', rows: inventory('second') },
      { type: 'result', id: send, ok: true, waiting: { key: 1, agent: 'codex', action: '' } },
    ]
    expect(actions.reduce(drafts, initialDrafts).previous)
      .toEqual([{ text: '> Quoted\nReply', from: origin, status: 'unsent' }])
  })
  it('recovers unsent copies across disconnect, navigation, removal and replacement, including a late hold', () => {
    for (const state of [
      drafts(newer, { type: 'stop' }),
      drafts(held, { type: 'navigate' }),
      drafts(newer, { type: 'navigate' }),
      drafts(newer, { type: 'inventory', rows: [] }),
      drafts(newer, { type: 'inventory', rows: inventory('second') }),
      drafts(drafts(pending, { type: 'inventory', rows: [] }), ack),
    ]) {
      expect(state.waiting).toEqual([])
      expect(state.previous).toContainEqual({ text: 'Original', from: origin, status: 'unsent' })
      expect(drafts(state, { type: 'inventory', rows: inventory('first') }).waiting).toEqual([])
    }
    expect(drafts(newer, { type: 'stop' }).active).toEqual(newer.active)
  })

  it('cancels the exact message and ignores stale cancellation and release attempts', () => {
    const [item] = held.waiting
    const cancel = { type: 'cancel', item } as const
    expect(drafts(held, cancel)).toEqual(written)
    const cancelled = drafts(newer, cancel)
    expect(cancelled.active).toEqual(newer.active)
    expect(cancelled.previous).toEqual([{ text: 'Original', from: origin, status: 'unsent' }])
    expect(drafts(cancelled, { type: 'send', id: Symbol(), item })).toEqual(cancelled)
    expect(drafts(cancelled, cancel)).toEqual(cancelled)
  })

  it('disarms a late no-write reply even if the same peer and generation immediately reappear', () => {
    const disconnected = drafts(pending, { type: 'stop' })
    const back = drafts(disconnected, { type: 'inventory', rows: inventory('first') })
    expect(drafts(back, ack)).toMatchObject({
      active: { status: 'unknown', text: 'Original' }, waiting: [], previous: [],
    })
    const transient = drafts(pending, { type: 'inventory', rows: inventory('second') })
    const restored = drafts(transient, { type: 'inventory', rows: inventory('first') })
    expect(drafts(restored, ack).waiting).toEqual([])
    const id = Symbol()
    const sending = drafts(newer, { type: 'send', item: held.waiting[0], id })
    const lost = drafts(sending, { type: 'stop' })
    expect(drafts(lost, { type: 'result', id, ok: true })).toMatchObject({
      active: { text: 'Different draft' }, waiting: [], previous: [{ text: 'Original', status: 'unknown' }],
    })
  })

  it('never retries a failed or deferred release and never clears new edits', () => {
    const second = Symbol()
    const two = drafts(drafts(newer, { type: 'send', id: second }), { ...ack, id: second, waiting: { ...waiting, key: 2 } })
    const [item, next] = two.waiting
    const id = Symbol()
    expect(drafts(two, { type: 'send', id, item: next })).toEqual(two)
    const sending = drafts(two, { type: 'send', id, item })
    expect(drafts(sending, { type: 'cancel', item })).toEqual(sending)
    const edited = drafts(sending, { ...edit, text: 'Third' })
    const sent = drafts(edited, { type: 'result', id, ok: true })
    expect(sent.waiting).toEqual([next])
    expect(sent.active.text).toBe('Third')
    for (const result of [{ ...ack, id }, { type: 'result' as const, id, ok: false }]) {
      const state = drafts(edited, result)
      expect(state.waiting).toEqual([])
      expect(state.previous.map((d) => d.status)).toEqual([result.ok ? 'unsent' : 'unknown', 'unsent'])
      expect(state.active.text).toBe('Third')
      expect(drafts(state, { type: 'result', id, ok: true })).toEqual(state)
    }
  })
})
