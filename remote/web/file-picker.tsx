import { useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react'
import { AtSign, ClipboardPaste, ImagePlus, FilePlus2, Folder, FileText, Paperclip, X } from 'lucide-react'
import { ATTACHMENT_EXTENSIONS, MAX_PROMPT_LENGTH, type Response } from '../../src/remote/protocol'
import { fileProblem, latestOnly, referenceAt, replaceReference } from './composer-files'
import type { useComposer } from './use-composer'
import './file-picker.css'

type Composer = ReturnType<typeof useComposer>['composer']

function useLocalUrl(file: File, download: boolean) {
  const [src, set] = useState<string>()
  useLayoutEffect(() => {
    if (!download && !/^image\/(png|jpeg|webp)$/.test(file.type)) return set(undefined)
    // Downloads must never render user-supplied active content in our origin.
    const blob = download ? file.slice(0, file.size, 'application/octet-stream') : file
    const url = URL.createObjectURL(blob)
    set(url)
    return () => URL.revokeObjectURL(url)
  }, [file, download])
  return src
}

export function RecoveredFile({ file }: { file: File }) {
  const url = useLocalUrl(file, true)
  return (
    <a className="recovered-file" href={url} download={file.name}>
      <Preview file={file} /><span>Save <bdi>{file.name}</bdi></span>
    </a>
  )
}

function Preview({ file }: { file: File }) {
  const src = useLocalUrl(file, false)
  return src ? <img alt="" src={src} /> : <FileText size={18} />
}

export function AttachedFiles({ composer, enabled }: { composer: Composer; enabled: boolean }) {
  const { files, setFiles, sending } = composer
  if (!files?.length) return null
  return (
    <div className="attachments" role="group" aria-label="Attachments">
      {enabled && !sending && <small role="status">Ready to upload on Send</small>}
      {!enabled && <small>Remove files or return to a regular message.</small>}
      {sending && <small role="status">Sending…</small>}
      {files.map((file, i) => (
        <button key={i + file.name + file.lastModified} aria-label={'Remove ' + file.name} disabled={sending}
          onClick={() => setFiles(files.filter((_, n) => n !== i))}>
          <Preview file={file} /><bdi>{file.name}</bdi><X size={16} />
        </button>
      ))}
    </div>
  )
}

async function clipboardImages() {
  const files: File[] = []
  for (const item of await navigator.clipboard.read()) {
    const mime = item.types.find(t => /^image\/(png|jpeg|webp)$/.test(t))
    if (mime) files.push(new File([await item.getType(mime)], 'screenshot.' + mime.slice(6), { type: mime }))
  }
  return files
}

export function useFilePicker(composer: Composer, enabled: boolean, expanded: boolean) {
  const { files = [], setFiles, draft, sending, notify, edit, search } = composer
  const editor = useRef<HTMLTextAreaElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [menu, open] = useState(false)
  const dismissed = useRef<number>(undefined)
  const pending = useRef<number>(undefined)
  const [caret, track] = useState(-1)
  const [reading, read] = useState(false)
  const [index, highlight] = useState(0)
  const [result, receive] = useState<Response>()
  const canAdd = enabled && !sending && !reading
  const range = canAdd && !menu && expanded && caret >= 0 ? referenceAt(draft, caret) : undefined
  const query = range?.query
  const matches = result?.matches ?? []
  const active = useRef<HTMLButtonElement>(null)
  const clipboardRequest = useRef<symbol>(undefined)
  const ask = useRef(search)
  ask.current = search
  const [lookup] = useState(() => latestOnly((text: string) => ask.current(text), receive))
  useLayoutEffect(() => {
    // A delayed permission response must never restore a removed file,
    // modify another draft, or attach to a command.
    read(false)
    return () => { clipboardRequest.current = undefined }
  }, [composer.files, enabled])
  useLayoutEffect(() => {
    if (!canAdd) open(false)
  }, [canAdd])
  useLayoutEffect(() => {
    // Inventory updates recreate search, but only a new query should start
    // another request. The session remounts this editor on target changes.
    receive(undefined)
    highlight(0)
    if (query === undefined) return
    const timer = setTimeout(() => lookup.want(query), 160)
    return () => { clearTimeout(timer); lookup.cancel() }
  }, [query])
  useLayoutEffect(() => {
    active.current?.scrollIntoView({ block: 'nearest' })
  }, [index, result])

  function add(next: File[]) {
    const chosen = [...files, ...next]
    const problem = fileProblem(chosen)
    notify(problem ?? '')
    if (!problem) setFiles(chosen)
    dismiss()
  }
  function dismiss() {
    open(false)
    track(-1)
  }
  function paste(e: ClipboardEvent<HTMLTextAreaElement>) {
    // Spreadsheets often include an image alongside copied cells. Leave
    // text to native paste. The menu explicitly requests the image instead.
    if (!e.clipboardData.files.length || e.clipboardData.getData('text/plain')) return
    e.preventDefault()
    if (canAdd) add(Array.from(e.clipboardData.files))
    else notify('Paste images into a regular message on a supported desktop.')
  }
  async function fromClipboard() {
    dismiss()
    const id = Symbol()
    clipboardRequest.current = id
    read(true)
    const pictures = await clipboardImages().catch(() => undefined)
    if (clipboardRequest.current !== id) return
    read(false)
    if (pictures?.length) add(pictures)
    else {
      notify(pictures ? 'No image on the clipboard. Choose a saved screenshot.'
        : 'Clipboard access unavailable. Choose a saved screenshot or paste into the message.')
      open(true)
    }
  }
  function choose(images: boolean) {
    dismiss()
    const field = input.current
    if (!field) return
    field.accept = images ? 'image/*' : ATTACHMENT_EXTENSIONS.map(x => '.' + x).join(',')
    field.click()
  }
  useLayoutEffect(() => {
    const position = pending.current
    if (position === undefined) return
    pending.current = undefined
    editor.current?.setSelectionRange(position, position)
  })

  function insert(text: string, position: number) {
    if (text.length > MAX_PROMPT_LENGTH) return notify('Shorten the message to add a reference.')
    open(false)
    edit(text)
    editor.current?.focus()
    track(position)
    pending.current = position
    dismissed.current = undefined
  }
  function mention() {
    const field = editor.current!
    const before = draft.slice(0, field.selectionStart)
    const prefix = before + (/\S$/.test(before) ? ' @' : '@')
    const after = draft.slice(field.selectionEnd)
    insert(prefix + (/\S/.test(after[0] ?? '') ? ' ' : '') + after, prefix.length)
  }
  function choose(path: string) {
    if (!range) return
    const next = replaceReference(draft, range, path)
    insert(next.text, next.caret)
  }
  function key(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || (!menu && !range)) return
    if (e.key === 'Escape') {
      dismissed.current = caret
      dismiss()
    } else if (!matches.length || !range) return
    else if (e.key === 'ArrowDown') highlight((index + 1) % matches.length)
    else if (e.key === 'ArrowUp') highlight((index + matches.length - 1) % matches.length)
    else if (e.key === 'Enter' && !e.shiftKey) choose(matches[index].path)
    else return
    e.preventDefault()
    e.stopPropagation()
  }
  function selection(field: HTMLTextAreaElement, changed = false) {
    if (!changed && dismissed.current === field.selectionStart) return
    dismissed.current = undefined
    track(field.selectionStart === field.selectionEnd ? field.selectionStart : -1)
    open(false)
  }

  return {
    menu, reading, editor, selection, key, paste, dismiss,
    trigger: (
      <>
        {enabled && (reading ? (
          <button className="paperclip" aria-label="Cancel paste" onClick={() => {
            clipboardRequest.current = undefined
            read(false)
          }}><X size={19} /></button>
        ) : (
          <button className="paperclip" disabled={!canAdd} aria-label="Attachments and references"
            aria-expanded={menu} onClick={() => open(!menu)}><Paperclip size={19} /></button>
        ))}
        {/* Keep the native chooser attached while the same pane changes status.
            Only local staging is allowed until the pane accepts files again. */}
        <input ref={input} hidden type="file" multiple
          onChange={e => {
            if (e.target.files?.length) {
              if (sending || reading) notify('Could not attach while busy. Choose the file again.')
              else add(Array.from(e.target.files))
            }
            e.target.value = ''
          }} />
      </>
    ),
    popup: menu ? (
      <div className="slash-options file-picker">
        <button onClick={() => choose(false)}><FilePlus2 size={18} />Choose files</button>
        <button onClick={() => choose(true)}><ImagePlus size={18} />Choose screenshot</button>
        <button onClick={fromClipboard}><ClipboardPaste size={18} />Paste screenshot</button>
        <button onClick={mention}><AtSign size={18} />Reference project file</button>
      </div>
    ) : range && (
      <div className="slash-options file-picker" role="group" aria-label="Project files">
        {!matches.length && <p role="status">{result?.error || (result ? 'No matching files' : 'Searching…')}</p>}
        {matches.map(({ path, directory }, i) => (
          <button key={path} ref={i === index ? active : undefined} aria-current={i === index}
            onClick={() => choose(path)}>
            {directory ? <Folder size={17} /> : <FileText size={17} />}<bdi>{path}</bdi>
          </button>
        ))}
      </div>
    ),
  }
}
