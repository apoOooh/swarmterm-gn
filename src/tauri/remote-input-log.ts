import { invoke } from '@tauri-apps/api/core'

export type InputLogValue = string | number | boolean | null

/** Appends one refused phone input to `remote-input.log` in the diagnostics
 *  folder; best effort, never throws. */
export function remoteInputLog(data: Record<string, InputLogValue>): void {
  void invoke('diagnostics_remote_input_log', { line: JSON.stringify(data) }).catch(() => undefined)
}
