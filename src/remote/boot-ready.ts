type WorkspaceState = { writable: boolean; autostarting: boolean; opening: string[] }

/** Remote may still read its credentials. Longer is its own problem: a phone
 * that cannot connect must not keep the user from the desktop. */
const REMOTE_MS = 10_000
/** Below the native limit (WATCHDOG in remote_boot.rs), which closes the app. */
export const STALL_MS = 45_000

export type Startup = {
  expected: [string, string][] | null
  workspace: () => WorkspaceState
  remote: () => { status: string }
  generation: (id: string) => string | undefined
  /** The worker's panes that still run without being attached. Rejects if a
   * host of the worker cannot be asked. */
  waiting: () => Promise<[string, string][]>
  acknowledge: () => Promise<void>
  /** The user decides once this fires. Acknowledging stays possible. */
  stalled: () => void
}

// Called only from the committed App after wireSavedWorkspaces(). Accepting
// proves that the original panes are attached. Whether Remote is paired, paused
// or blocked says nothing about that and never holds the desktop back.
export function waitForStartup({ expected, workspace, remote, generation, waiting, acknowledge, stalled }: Startup) {
  const began = Date.now()
  let open = expected
  let busy = false, reported = false, next = 0, delay = 500
  function ready() {
    if (!open) return true
    const saved = workspace()
    return saved.writable && !saved.autostarting && !saved.opening.length &&
      (remote().status !== 'Loading' || Date.now() - began >= REMOTE_MS) &&
      open.every(([id]) => generation(id))
  }
  /** A CLI can end after the check and before its pane is attached. The pane
   * then starts a new one. The old one must be gone, or both would run. */
  async function settle() {
    const replaced = (open ?? []).filter(([id, spawn]) => generation(id) !== spawn)
    if (!replaced.length) return
    const left = await waiting()
    if (replaced.some(([id]) => left.some(pane => pane[0] === id))) throw new Error('A session was replaced')
    open = open!.filter(pane => !replaced.includes(pane))
  }
  async function check() {
    if (expected && !reported && Date.now() - began >= STALL_MS) {
      reported = true
      stalled()
    }
    if (busy || Date.now() < next || !ready()) return
    busy = true
    try {
      await settle()
      await acknowledge()
      clearInterval(timer)
    } catch {
      // The native side can briefly fail to get a lease or reach a host. An
      // ordinary start needs no message, a takeover reports it through `stalled`.
      next = Date.now() + delay
      delay = Math.min(delay * 2, 10_000)
    } finally { busy = false }
  }
  // Wait at least one event-loop turn after the effect. A failed mount or
  // unmount cancels this callback before it can accept the transfer.
  const timer = setInterval(() => void check(), 100)
  return () => clearInterval(timer)
}
