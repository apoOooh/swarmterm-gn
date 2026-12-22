/** An animation frame, or a timer while the window is hidden: a hidden window
 * gets no frames, and a pane opened from the phone must still start. */
export function frameOrTimer(ms: number): {
  request: (callback: () => void) => number
  cancel: (handle: number) => void
} {
  const timers = new Map<number, ReturnType<typeof setTimeout>>()
  const cancel = (frame: number): void => {
    clearTimeout(timers.get(frame))
    timers.delete(frame)
    cancelAnimationFrame(frame)
  }
  return {
    cancel,
    request: callback => {
      const run = (): void => {
        if (!timers.has(frame)) return
        cancel(frame)
        callback()
      }
      const frame = requestAnimationFrame(run)
      timers.set(frame, setTimeout(run, ms))
      return frame
    }
  }
}

/** Run at most one keyed task per animation frame, yielding between tasks. */
export function createFrameTaskQueue(
  requestFrame: (callback: () => void) => number,
  cancelFrame: (handle: number) => void
): { enqueue: (key: string, task: () => void) => void; cancel: (key: string) => void } {
  const tasks = new Map<string, () => void>()
  let frame: number | undefined
  const schedule = (): void => {
    if (frame !== undefined || tasks.size === 0) return
    frame = requestFrame(() => {
      frame = undefined
      const next = tasks.entries().next().value
      if (!next) return
      tasks.delete(next[0])
      try { next[1]() } finally { schedule() }
    })
  }
  return {
    enqueue: (key, task) => { tasks.set(key, task); schedule() },
    cancel: key => {
      tasks.delete(key)
      if (tasks.size === 0 && frame !== undefined) {
        cancelFrame(frame)
        frame = undefined
      }
    }
  }
}
