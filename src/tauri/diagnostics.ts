import { invoke } from '@tauri-apps/api/core'
import { poolLogLine, type PoolLogEvent, type PoolLogValue } from '@/lib/pool-log'

/** Settings → Terminal → Diagnostics (SWA-85), persisted in Rust (`diagnostics.rs`). */
export interface DiagnosticsView {
  /** Write a local dump when the window hangs (in effect: saved choice and no lock). */
  hangDumps: boolean
  /** `DisableHangDumps` (admin policy or Corp edition) forces dumps off. */
  locked: boolean
  /** Folder of `ui-stalls.log` and the dumps. */
  folder: string | null
}

export const getDiagnostics = (): Promise<DiagnosticsView> => invoke('diagnostics_get')

export const setHangDumps = (hangDumps: boolean): Promise<DiagnosticsView> =>
  invoke('diagnostics_set', { hangDumps })

/** Appends one pool rotation line (`lib/pool-log`) to the diagnostics
 *  folder; best effort, never throws. */
export function poolLog(terminalId: string, event: PoolLogEvent, data?: Record<string, PoolLogValue>): void {
  void invoke('diagnostics_pool_log', { line: poolLogLine(terminalId, event, data) }).catch(() => undefined)
}

/** Appends one line of the remote connection log (`remote/log`), best effort. */
export function appendRemoteLog(line: string): void {
  void invoke('diagnostics_remote_log', { line }).catch(() => undefined)
}

/** Appends one refused phone input (`remote/input-log`), best effort. */
export function appendInputLog(line: string): void {
  void invoke('diagnostics_remote_input_log', { line }).catch(() => undefined)
}
