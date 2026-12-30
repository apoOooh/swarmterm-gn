import { useId, useRef, useState } from 'react'
import { homeScreenApp } from './display'
import { pastedLink } from './invitation'

// Nobody types this many characters at once.
const PASTED = 20

/** The first address of a `text/uri-list`, which can have comments and more lines. */
const address = (list: string) => list.split(/\r?\n/).find(line => line && !line.startsWith('#')) ?? ''

/**
 * For a window that no scanned link reaches, such as the Home Screen app on
 * iPhone. The link holds a secret: it never enters React state, and the field is
 * empty again before anything looks at it.
 */
export function PasteLink({ open }: { open: (hash: string) => void }) {
  const id = useId()
  const field = useRef<HTMLInputElement>(null)
  const length = useRef(0)
  // Counts, so that a second refusal is announced again.
  const [refused, refuse] = useState(0)
  function take(text: string) {
    field.current!.value = ''
    length.current = 0
    const hash = pastedLink(text)
    refuse(count => hash ? 0 : count + 1)
    if (hash) open(hash)
  }
  return (
    // No name and no action: nothing to submit or to remember.
    <form className="paste-link" autoComplete="off" onSubmit={event => {
      event.preventDefault()
      take(field.current!.value)
    }}>
      <label htmlFor={id}>Paste pairing link</label>
      <p id={id + 'help'}>
        {homeScreenApp()
          ? 'Point the camera at the QR code on your PC. Copy the link instead of opening it, and paste it here.'
          : 'If scanning does not open this page, copy the link of the QR code and paste it here.'}
      </p>
      <input ref={field} id={id} type="text" inputMode="url" autoComplete="off" autoCorrect="off" autoCapitalize="none"
        spellCheck={false} aria-describedby={id + 'help'}
        onPaste={event => {
          const text = event.clipboardData.getData('text/plain') || address(event.clipboardData.getData('text/uri-list'))
          // Some keyboards expose the text only in the input event.
          if (!text) return
          event.preventDefault()
          take(text)
        }}
        // A keyboard's own clipboard types the text instead of pasting it.
        onInput={event => {
          const { value } = event.currentTarget
          // While composing, `data` is the whole word so far.
          const { data, inputType, isComposing } = event.nativeEvent as InputEvent
          // It can replace text of any length.
          if (inputType === 'insertFromPaste' || inputType === 'insertFromDrop') return take(value)
          const inserted = isComposing ? 0 : data?.length ?? 0
          if (Math.max(inserted, value.length - length.current) > PASTED) take(value)
          else length.current = value.length
        }} />
      <button>Use link</button>
      {!!refused && <p key={refused} role="alert">That is not a pairing link from this site. Copy a fresh one from the QR code on your PC.</p>}
    </form>
  )
}
