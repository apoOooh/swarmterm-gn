import {
  ATTACHMENT_BYTES, ATTACHMENT_CHUNK_BYTES, ATTACHMENT_COUNT, ATTACHMENT_EXTENSIONS,
  notSent, type Pane, type PaneCommand, type Response,
} from '../../src/remote/protocol'
import { answering } from './drafts'

export function allowsFiles(p?: Pane) {
  if (!p?.files || !p.generation || p.question || answering(p) || p.phase === 'exited') return false
  // The PC can see a regular composer even while the status reports a
  // background question or the agent has yet to report a status.
  if (p.input === 'message') return !p.menu
  return (p.status === 'idle' || p.status === 'working') && !p.input
}

/** Choosing files for a draft is local. Upload and Send still require allowsFiles. */
export function canStageFiles(p?: Pane) {
  return allowsFiles(p) || (!!p?.files && !!p.generation && p.status === 'blocked' &&
    p.input === 'wait' && !p.question && !p.menu)
}

export function fileProblem(files: File[]) {
  if (files.length > ATTACHMENT_COUNT) return 'Attach up to ' + ATTACHMENT_COUNT + ' files.'
  for (const file of files) {
    if (!file.size || file.size > ATTACHMENT_BYTES) return 'Choose a nonempty file up to 8 MB.'
    if (!ATTACHMENT_EXTENSIONS.some(ext => file.name.toLowerCase().endsWith('.' + ext))) {
      return 'Supported files: ' + ATTACHMENT_EXTENSIONS.join(', ')
    }
  }
}

export async function uploadFiles(files: File[], request: (command: PaneCommand) => Promise<Response>) {
  const handles: string[] = []
  for (const file of files) {
    const { name, size } = file
    let handle: string | undefined
    for (let offset = 0; offset < size; offset += ATTACHMENT_CHUNK_BYTES) {
      const bytes = new Uint8Array(await file.slice(offset, offset + ATTACHMENT_CHUNK_BYTES).arrayBuffer())
      // Keep argument counts below mobile JS engine limits.
      let raw = ''
      for (let i = 0; i < bytes.length; i += 4096) raw += String.fromCharCode(...bytes.subarray(i, i + 4096))
      const reply = await request({ op: 'attachment.upload', offset, data: btoa(raw), name, size, handle })
      if (reply.error || !reply.handle || (handle && reply.handle !== handle)) {
        // The message follows the upload, so no failure here can have sent it.
        return { error: reply.error && notSent(reply)
          ? reply.error : 'Not sent. The upload was interrupted. Send again.' }
      }
      handle = reply.handle
    }
    if (!handle) return { error: 'Empty attachment.' }
    handles.push(handle)
  }
  return { handles }
}

// Typing outruns a search in a large project. Keep one request in flight
// and afterwards ask only for the text that is current by then.
export function latestOnly<Q, R>(ask: (query: Q) => Promise<R>, show: (result: R) => void) {
  let wanted: { query: Q } | undefined
  let asking = false
  async function run() {
    if (asking || !wanted) return
    asking = true
    const asked = wanted
    const result = await ask(asked.query).catch(() => undefined)
    asking = false
    if (wanted !== asked) return run()
    wanted = undefined
    if (result !== undefined) show(result)
  }
  return {
    want(query: Q) {
      wanted = { query }
      void run()
    },
    cancel() { wanted = undefined },
  }
}

const separator = /[\s,;:!?)\]}…]/

function referenceTail(suffix: string, quoted: boolean) {
  if (quoted) {
    // The first quote on this line closes a multiword path only at a
    // token boundary. A quote followed by prose opens a separate phrase.
    const close = /^[^"\r\n]*"/.exec(suffix)?.[0]
    return close && boundary(suffix.slice(close.length)) ? close.length : 0
  }
  // Internal dots belong to filenames. Trailing dots end the sentence.
  const stop = suffix.search(separator)
  let end = stop < 0 ? suffix.length : stop
  while (end && suffix[end - 1] === '.') end--
  return end
}

function boundary(tail: string) {
  return !tail || tail.startsWith('.') || separator.test(tail[0])
}

export function referenceAt(text: string, caret: number) {
  // A quoted query lets the user type spaces without sending subsequent prose to search.
  const match = /(?:^|[\s(])@(?:"([^"\r\n]{0,128})|([^\s"]{0,128}))$/.exec(text.slice(0, caret))
  if (!match) return
  const query = match[1] ?? match[2]
  const quoted = match[1] !== undefined
  const start = caret - query.length - (quoted ? 2 : 1)
  return { start, end: caret + referenceTail(text.slice(caret), quoted), query }
}

export function replaceReference(text: string, range: { start: number; end: number }, path: string) {
  const token = '@' + (/\s/.test(path) ? '"' + path + '"' : path)
  const prefix = text.slice(0, range.start) + token
  const tail = text.slice(range.end)
  const space = !tail || !boundary(tail)
  return { text: prefix + (space ? ' ' : '') + tail, caret: prefix.length + Number(space || tail.startsWith(' ')) }
}
