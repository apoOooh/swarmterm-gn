import { describe, expect, it } from 'vitest'
import { drafts, initialDrafts } from '../../remote/web/drafts'
import { fileProblem, referenceAt, replaceReference, uploadFiles } from '../../remote/web/composer-files'
import { ATTACHMENT_BYTES, ATTACHMENT_CHUNK_BYTES, type PaneCommand } from './protocol'

describe('file composer', () => {
  const files = [new File(['test'], 'notes.txt')]
  const origin = 'pane'
  const attached = drafts(initialDrafts, { type: 'files', files, origin })
  const id = Symbol()
  it('parks attachment-only drafts and keeps them separate through edits', () => {
    const away = drafts(attached, { type: 'navigate' })
    expect(away.previous[0]?.files).toEqual(files)
    const back = drafts(away, { type: 'navigate', destination: origin })
    const edit = drafts(back, { type: 'edit', origin, text: 'a' })
    expect(drafts(edit, { type: 'edit', origin, text: '' }).active.files).toEqual(files)
    expect(drafts(edit, { type: 'files', origin: 'other', files: [] })).toBe(edit)
    expect(drafts(back, { type: 'files', origin, files: [] })).toEqual(initialDrafts)
  })
  it('only clears attachments on confirmed delivery', () => {
    const sending = drafts(attached, { type: 'send', id })
    expect(sending.active.pending).toBe(id)
    expect(drafts(sending, { type: 'files', origin, files: [] })).toBe(sending)
    expect(drafts(sending, { type: 'result', id, ok: true })).toEqual(initialDrafts)
    const failed = drafts(sending, { type: 'result', id, ok: false })
    expect(failed.active.files).toEqual(files)
    const lost = drafts(sending, { type: 'stop' })
    expect(lost.active.status).toBe('unknown')
    const interrupted = drafts(sending, { type: 'stop', unsent: id })
    expect(interrupted.active).toMatchObject({ status: 'unsent', files })
    expect(lost.active.files).toEqual(files)
    expect(drafts(lost, { type: 'result', id, ok: true })).toEqual(lost)
    expect(drafts(sending, { type: 'inventory', rows: [] }).previous[0]?.files).toEqual(files)
  })
  it('distinguishes mail, quoted paths and bare words without replacing adjacent prose', () => {
    for (const q of ['person@example', 'see @file now', '@' + 'x'.repeat(129), '@"two words"']) {
      expect(referenceAt(q, q.length)).toBeUndefined()
    }
    const text = 'See @"src file", please'
    const range = referenceAt(text, 10)!
    expect(range.query).toBe('src ')
    expect(replaceReference(text, range, 'other path')).toEqual({ text: 'See @"other path", please', caret: 17 })
    const path = '@"src file.ts" next'
    expect(replaceReference(path, referenceAt(path, 5)!, 'other.ts')).toEqual({ text: '@other.ts next', caret: 10 })
    const prose = '@"src explain "this"'
    expect(replaceReference(prose, referenceAt(prose, 5)!, 'a b').text).toBe('@"a b" explain "this"')
    const word = '(@src) and @ui'
    expect(replaceReference(word, referenceAt(word, 3)!, 'folder/x').text).toBe('(@folder/x) and @ui')
  })

  it('keeps punctuation after quoted and bare paths while replacing dotted filenames', () => {
    for (const token of ['@"src file.test.ts"', '@src.test.ts']) {
      for (const tail of ['.', '...', '. Next', ': see below', '?!', ']', ');', '…']) {
        const text = 'See ' + token + tail
        expect(replaceReference(text, referenceAt(text, 9)!, 'other.ts')).toEqual({
          text: 'See @other.ts' + tail, caret: 13,
        })
      }
    }
  })

  it('bounds local choices and stops on a failed or changed handle', async () => {
    expect(fileProblem(files)).toBeUndefined()
    expect(fileProblem(Array(5).fill(files[0]))).toContain('4')
    expect(fileProblem([new File([], 'empty.txt')])).toContain('nonempty')
    expect(fileProblem([new File(['a'], 'hidden.exe')])).toContain('Supported')
    expect(fileProblem([{ name: 'big.png', size: ATTACHMENT_BYTES + 1 } as File])).toContain('8 MB')
    const multi = new File([new Uint8Array(ATTACHMENT_CHUNK_BYTES), '123'], 'log.txt')
    const chunks: PaneCommand[] = []
    const result = await uploadFiles([multi], async command => {
      chunks.push(command)
      return { id: '', handle: 'one' }
    })
    expect(result.handles).toEqual(['one'])
    expect(chunks[1]).toMatchObject({ data: 'MTIz', offset: ATTACHMENT_CHUNK_BYTES, handle: 'one' })
    const refused = 'Not sent. The upload expired. Send the files again.'
    expect(await uploadFiles(files, async () => ({ id: '', error: refused }))).toEqual({ error: refused })
    // A lost reply reads like an unknown delivery, but no message was sent yet.
    expect(await uploadFiles(files, async () => ({ id: '', error: 'Delivery unknown.' })))
      .toEqual({ error: 'Not sent. The upload was interrupted. Send again.' })
    let index = 0
    expect((await uploadFiles([multi], async () => ({ id: '', handle: String(++index) }))).error).toBeTruthy()
  })
})
