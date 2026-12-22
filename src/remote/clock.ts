/**
 * Timers that keep their pace while the window is hidden. Closing the window
 * only hides it to the tray, and that is when remote control is used most.
 * After five minutes Chromium then runs a page's repeating timers once per
 * minute, which would delay heartbeats, retries and updates for the phone.
 */
const pending = new Map<number, () => void>()
let worker: Worker | undefined
let failed = false
let last = 0

function ticker() {
  if (worker || failed) return worker
  try {
    worker = new Worker(new URL('./clock.worker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = ({ data }) => pending.get(data)?.()
  } catch {
    // Tests and a blocked worker leave only the page's own timers.
    failed = true
  }
  return worker
}

/** Runs once after `ms`. Returns a function that cancels it. */
export function later(run: () => void, ms: number) {
  const id = ++last
  const cancel = () => {
    clearTimeout(timer)
    pending.delete(id)
  }
  const fire = () => {
    cancel()
    run()
  }
  // The page keeps a timer of its own in case the worker never answers.
  // Whichever comes first runs, and only once.
  const timer = setTimeout(fire, ms)
  pending.set(id, fire)
  ticker()?.postMessage([id, ms])
  return cancel
}

/** The window is minimized, covered or in the tray. */
export const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'

export const sleep = (ms: number) => new Promise<void>(resolve => { later(resolve, ms) })
