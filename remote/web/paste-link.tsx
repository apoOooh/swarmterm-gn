import { useId, useRef, useState } from 'react'
import { homeScreenApp } from './display'
import { pastedLink } from './invitation'

// Nobody types this much between two input events.
const PASTED = 20

/**
 * For a window that no scanned link reaches, such as the Home Screen app on
 * iPhone. The link holds a secret: it never enters React state, and the field is
 * empty again before anything looks at it.
 */
export function PasteLink({ open }: { open: (hash: string) => void }) {
  const id = useId()
  const field = useRef<HTMLInputElement>(null)
  const length = useRef(0)
  const [refused, refuse] = useState(false)
  function take(text: string) {
    field.current!.value = ''
    length.current = 0
    const hash = pastedLink(text)
    refuse(!hash)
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
          event.preventDefault()
          take(event.clipboardData.getData('text'))
        }}
        // A keyboard's own clipboard types the text instead of pasting it.
        onInput={event => {
          const { value } = event.currentTarget
          if (value.length - length.current > PASTED) take(value)
          else length.current = value.length
        }} />
      <button>Use link</button>
      {refused && <p role="alert">That is not a pairing link from this site. Copy a fresh one from the QR code on your PC.</p>}
    </form>
  )
}
