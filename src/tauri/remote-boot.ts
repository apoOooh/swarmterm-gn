import { invoke } from '@tauri-apps/api/core'

/** Panes to adopt from the worker that ran before sign-in, as [pane id,
 * spawn id]. Null: an ordinary start with nothing to take over. */
export const takeOverDesktop = (): Promise<[string, string][] | null> =>
  invoke('remote_desktop_ready', { complete: false })
/** Ends the takeover. `force` accepts panes that could not be verified. */
export const acceptDesktop = (force = false): Promise<void> =>
  invoke('remote_desktop_ready', { complete: true, force })
/** The window runs. Answers whether Remote before sign-in is set up. */
export const bootPulse = (): Promise<boolean> => invoke('remote_boot_pulse')
/** Codes of what would not work at the next restart (`remote_boot/check.rs`). */
export const bootReport = (): Promise<string[]> => invoke('remote_boot_report')
export const saveBootPanes = (panes: unknown[]): Promise<void> => invoke('save_boot_panes', { panes })
