type WorkspaceState = { writable: boolean; autostarting: boolean; opening: string[] }
type RemoteState = { enabled: boolean; paired: boolean; paused: boolean; status: string }

// Called only from the committed App after wireSavedWorkspaces(). The
// native watchdog handles failure or a stalled renderer. An offline socket
// with an active retry loop is viable, a pending DPAPI read is not.
export function waitForStartup(
  expected: [string, string][] | null,
  workspace: () => WorkspaceState,
  remote: () => RemoteState,
  generation: (id: string) => string | undefined,
  acknowledge: () => Promise<void>,
) {
  function check() {
    if (expected) {
      const saved = workspace()
      if (saved.autostarting || saved.opening.length) return
      const current = remote()
      if (!saved.writable || !current.enabled || !current.paired || current.paused ||
          !['Connecting…', 'Online', 'Offline · retrying'].includes(current.status)) return
      if (expected.some(([id, spawn]) => generation(id) !== spawn)) return
    }
    clearInterval(timer)
    void acknowledge()
  }
  // Wait at least one event-loop turn after the effect. A failed mount or
  // unmount cancels this callback before it can accept the transfer.
  const timer = setInterval(check, 100)
  return () => clearInterval(timer)
}
