/**
 * Keyboard-focus policy: in a terminal app the shell owns the keyboard, so DOM
 * focus must fall back to the active terminal whenever it lands on app chrome.
 *
 * Without this, focus silently parks on a tab / navbar item / pane root — all
 * of which dnd-kit makes focusable (`tabIndex: 0` on its drag nodes) — and every
 * keystroke is dropped. Worse, Tab (pressed constantly for shell completion) is
 * a browser focus-navigation key, so it walks the focus ring across the tab
 * titles instead of reaching the pty.
 */

/** The bits of `document.activeElement` the decision needs — keeps it testable without a DOM. */
export interface FocusedElementInfo {
  tagName: string
  isContentEditable: boolean
  /** Sits inside an open menu / dialog / popover, which owns focus while it lives. */
  inOverlay: boolean
  /** Explorer navigation and editor controls keep their own keyboard focus. */
  keyboardOwner?: boolean
  /** A modal dialog is open anywhere: it owns the keyboard even when focus has
   *  not (yet) moved into it — pulling focus to the xterm behind it would type
   *  the user's Enter/Esc into the shell. */
  modalOpen?: boolean
}

/** Open modal dialogs (`aria-modal`), which own the keyboard for their lifetime. */
export const MODAL_SELECTOR = '[role="dialog"][aria-modal="true"]'

/** Elements that legitimately hold the keyboard: the user is typing into them. */
const EDITABLE_TAGS = ['INPUT', 'TEXTAREA', 'SELECT']

/** Overlays that manage their own focus — Radix menus, dialogs, popovers. */
export const OVERLAY_SELECTOR =
  '[role="menu"],[role="dialog"],[role="listbox"],[data-radix-popper-content-wrapper]'

/** A field that not even a deliberate `focusTerminal` may interrupt, such as
 * the admin password: the rest of it would be typed into the terminal. */
export function keepsFocus(element: Pick<Element, 'closest'> | null): boolean {
  return !!element?.closest('[data-keeps-focus] input')
}

/** True when keyboard focus should be handed back to the active terminal. */
export function shouldReturnFocus(focused: FocusedElementInfo | null, modalOpen = false): boolean {
  if (modalOpen || focused?.modalOpen) return false
  if (focused === null) return true
  if (focused.inOverlay) return false
  if (focused.keyboardOwner) return false
  if (focused.isContentEditable) return false
  return !EDITABLE_TAGS.includes(focused.tagName.toUpperCase())
}

/**
 * True for a focused text field the user is typing into (input, textarea,
 * select, contenteditable) — but not xterm's hidden helper textarea: a
 * terminal holding focus is not "typing in a field", and treating it as one
 * would stop focus from moving on to the pane the user actually selected.
 */
export function isEditableElement(element: Pick<Element, 'tagName' | 'closest'> & { isContentEditable?: boolean } | null): boolean {
  if (element === null) return false
  if (element.closest('.xterm') !== null) return false
  if (element.isContentEditable === true) return true
  return EDITABLE_TAGS.includes(element.tagName.toUpperCase())
}

/** DOM adapter for `shouldReturnFocus` — the only part that touches the document. */
export function describeFocusedElement(element: Element | null): FocusedElementInfo | null {
  if (element === null) return null
  return {
    tagName: element.tagName,
    isContentEditable: element instanceof HTMLElement && element.isContentEditable,
    inOverlay: element.closest(OVERLAY_SELECTOR) !== null,
    keyboardOwner: element.closest('[data-keyboard-owner]') !== null,
    modalOpen: element.ownerDocument.querySelector(MODAL_SELECTOR) !== null
  }
}

/**
 * Marks a region whose clicks should hand the keyboard back to the terminal:
 * the tab strip, the navbar workspace list, and the panes themselves. Regions
 * that own the keyboard (Welcome, Settings, the right panel) are deliberately
 * unmarked, so this never fights them for focus.
 */
export const FOCUS_RETURN_ATTR = 'data-focus-return'
