import { useLayoutEffect, useRef } from 'react'
import './dialog.css'

export function useDialog(trigger: HTMLButtonElement | undefined, initialFocus: 'h2' | 'button', fallback?: string) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    // On iOS the keyboard can both shrink and pan the visible area without
    // moving a fixed dialog or changing media queries.
    const viewport = window.visualViewport
    function fit() {
      if (!viewport) return
      dialog.style.setProperty('--view-top', viewport.offsetTop + 'px')
      dialog.style.setProperty('--view-left', viewport.offsetLeft + 'px')
      dialog.style.setProperty('--view-width', viewport.width + 'px')
      dialog.style.setProperty('--view-height', viewport.height + 'px')
      dialog.querySelector('input:focus, textarea:focus')?.scrollIntoView({ block: 'nearest' })
    }
    fit()
    dialog.showModal()
    dialog.querySelector(initialFocus)?.focus({ preventScroll: true })
    viewport?.addEventListener('resize', fit)
    viewport?.addEventListener('scroll', fit)
    return () => {
      viewport?.removeEventListener('resize', fit)
      viewport?.removeEventListener('scroll', fit)
      dialog.close()
      // Touch activation doesn't always put focus on the invoking button.
      const target = trigger?.isConnected || !fallback ? trigger : document.querySelector<HTMLElement>(fallback)
      target?.focus({ preventScroll: true })
      // The same commit can withdraw the invoking button after this
      // cleanup. Defer the fallback until its replacement has mounted.
      if (fallback) queueMicrotask(() => {
        if (document.activeElement === document.body && (!trigger?.isConnected || trigger.disabled)) {
          document.querySelector<HTMLElement>(fallback)?.focus({ preventScroll: true })
        }
      })
    }
  }, [trigger, initialFocus, fallback])
  return ref
}
