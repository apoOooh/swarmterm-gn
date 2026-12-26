import { DrawButton } from './annotate'
import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react'
import { FileText } from 'lucide-react'
import { useDialog } from './dialog'

export function imageFile(file: File) {
  return /^image\/(png|jpeg|webp)$/.test(file.type) ||
    (!file.type && /\.(png|jpe?g|webp)$/i.test(file.name))
}

export function useLocalUrl(file: File, download: boolean) {
  const [src, set] = useState<string>()
  useLayoutEffect(() => {
    if (!download && !imageFile(file)) return set(undefined)
    // Downloads must never render user-supplied active content in our origin.
    const type = download ? 'application/octet-stream' : file.type || 'image/' + file.name.split('.').pop()!.toLowerCase().replace(/^jpg$/, 'jpeg')
    const blob = file.slice(0, file.size, type)
    const url = URL.createObjectURL(blob)
    set(url)
    return () => URL.revokeObjectURL(url)
  }, [file, download])
  return src
}

type Selection = { file: File; compact?: boolean; trigger: HTMLButtonElement }
const Preview = createContext<(selection: Selection) => void>(() => {})

export function FileScope({ children }: { children: ReactNode }) {
  const [selection, select] = useState<Selection>()
  return <Preview.Provider value={select}>
    {children}
    {selection && <Viewer {...selection} close={() => select(undefined)} />}
  </Preview.Provider>
}

function Viewer({ file, compact, trigger, close }: Selection & { close: () => void }) {
  const ref = useDialog(trigger, 'button', '.session-toggle')
  const src = useLocalUrl(file, false)
  const [actual, zoom] = useState(false)
  const [failed, fail] = useState(false)
  return <dialog ref={ref} className="media-dialog" aria-label="Attachment preview" onCancel={close}>
    <div className="media-preview">
      <bdi>{file.name}</bdi>
      {failed ? <p role="alert">Unable to preview this image.</p> :
        <div className="media-frame" data-actual={actual} role="region" aria-label="Image preview" tabIndex={actual ? 0 : -1}>
          {src && <img src={src} alt={file.name} onError={() => fail(true)} />}
        </div>}
      <div className="media-tools">
        <button onClick={close}>Close</button>
        {src && !failed && <DrawButton blob={file} name={file.name} original={compact ? file : undefined} done={close} />}
        {!failed && <button onClick={() => zoom(!actual)}>{actual ? 'Fit image' : 'Actual size'}</button>}
      </div>
    </div>
  </dialog>
}

export function FileTile({ file, compact }: { file: File; compact?: boolean }) {
  const open = useContext(Preview)
  const image = imageFile(file)
  const src = useLocalUrl(file, !image)
  const [failed, fail] = useState(false)
  if (!image) return <a className="recovered-file" href={src} download={file.name}>
    <FileText size={18} /><bdi>{file.name}</bdi>
  </a>
  const button = <button className={compact ? undefined : 'media-link'} aria-haspopup="dialog"
    aria-label={'Preview ' + file.name} onClick={event => open({ file, compact, trigger: event.currentTarget })}>
    <span className={compact ? undefined : 'media-thumb'}>
      {src && !failed ? <img loading="lazy" src={src} alt="" onError={() => fail(true)} /> : <FileText size={18} />}
    </span>
    <bdi>{file.name}</bdi>
  </button>
  return compact ? button : <span className="media-inline">{button}</span>
}
