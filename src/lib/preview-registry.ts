import { useBrowserStore } from '@/store/browser-store'
import {
  onPreviewClosed,
  onPreviewPopup,
  onPreviewState,
  previewBack,
  previewClose,
  previewForward,
  previewNavigate,
  previewOpen,
  previewReload,
  previewSetBounds,
  previewSetVisible
} from '@/tauri/preview'
import { boundsEqual, toLogicalBounds, type PreviewBounds } from '@/lib/preview-bounds'

/**
 * Pairs browser-store mutations with the native webview IPC so callers can't
 * get the two out of step (the terminal-registry pattern). Every IPC call
 * fails soft: on platforms where child webviews misbehave (Linux/webkitgtk)
 * the store still tracks state and the pop-out button remains the escape
 * hatch — a preview must never take the app down.
 */
const logSoft = (e: unknown): void => console.warn('preview:', e)

/**
 * Rust runs preview calls in the order they arrive, but separate invokes are
 * separate requests with no order guarantee, and a show overtaking the open it
 * belongs to would be lost. So each call leaves only once the one before it is
 * acknowledged; Rust acknowledges on queueing, before the webview does
 * anything, so the wait is short.
 */
let tail: Promise<void> = Promise.resolve()
function send(call: () => Promise<void>): void {
  tail = tail.then(call).catch(logSoft)
}

/**
 * Creation needs bounds before the placeholder has ever reported any (an MCP
 * open for a background pane): fall back to a hidden 1×1 — the webview is
 * created invisible and BrowserColumn syncs real bounds when it shows it.
 */
const lastBounds = new Map<string, PreviewBounds>()
const FALLBACK_BOUNDS: PreviewBounds = { x: 0, y: 0, width: 1, height: 1 }

export function openPreview(terminalId: string, url: string): void {
  useBrowserStore.getState().openPreview(terminalId, url)
  send(() => previewOpen(terminalId, url, lastBounds.get(terminalId) ?? FALLBACK_BOUNDS))
}

export function closePreview(terminalId: string): void {
  useBrowserStore.getState().closePreview(terminalId)
  lastBounds.delete(terminalId)
  send(() => previewClose(terminalId))
}

export function reloadPreview(terminalId: string): void {
  send(() => previewReload(terminalId))
}

// Store updates arrive via the resulting preview:state event, not here —
// history.back() on an empty session history produces no event and no change.
export function previewGoBack(terminalId: string): void {
  send(() => previewBack(terminalId))
}

export function previewGoForward(terminalId: string): void {
  send(() => previewForward(terminalId))
}

export function syncPreviewBounds(
  terminalId: string,
  rect: { x: number; y: number; width: number; height: number }
): void {
  const bounds = toLogicalBounds(rect)
  if (boundsEqual(bounds, lastBounds.get(terminalId))) return
  lastBounds.set(terminalId, bounds)
  send(() => previewSetBounds(terminalId, bounds))
}

export function setPreviewVisible(terminalId: string, visible: boolean): void {
  send(() => previewSetVisible(terminalId, visible))
}

/** Wire native webview events into the store. Call once at app mount. */
export function wirePreviewEvents(): () => void {
  const unState = onPreviewState((e) =>
    useBrowserStore.getState().applyNavState(e.terminalId, e)
  )
  // A denied window.open navigates the same preview in place (mobile-browser
  // style): session history keeps Back working, and no native OS window can
  // pop over the terminal grid.
  const unPopup = onPreviewPopup((e) => {
    send(() => previewNavigate(e.terminalId, e.url))
  })
  // Rust closed a webview we didn't ask it to (pane killed, shell exited, a
  // same-id respawn): fold that into the store the same way the user's own
  // close button does, so a stale preview doesn't survive it and the next
  // preview_open doesn't recreate a webview with nothing left to show it.
  const unClosed = onPreviewClosed((e) => closePreview(e.terminalId))
  return () => {
    void unState.then((f) => f())
    void unPopup.then((f) => f())
    void unClosed.then((f) => f())
  }
}
