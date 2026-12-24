import { invoke } from '@tauri-apps/api/core'

/**
 * Typed bridge for terminal link resolution. Path validation and editor
 * launching have to happen in Rust — a webview has no filesystem and cannot
 * spawn a process — so every link click crosses this boundary.
 */

/** Canonical path, or null when the candidate names no existing regular file. */
export function resolvePathLink(terminalId: string, cwd: string, candidate: string): Promise<string | null> {
  return invoke<string | null>('resolve_path_link', { terminalId, cwd, candidate })
}

/** Canonical path of an existing folder, or null (drag source / reveal in Files only). */
export function resolveDirLink(terminalId: string, cwd: string, candidate: string): Promise<string | null> {
  return invoke<string | null>('resolve_dir_link', { terminalId, cwd, candidate })
}

/** Whether a not plainly local folder a pane reported may become its live cwd (its own share, WSL). */
export function reportedCwdAllowed(terminalId: string, dir: string): Promise<boolean> {
  return invoke<boolean>('reported_cwd_allowed', { terminalId, dir })
}

/** First allowlisted editor id found on PATH, or null. */
export function findAvailableEditor(candidates: readonly string[]): Promise<string | null> {
  return invoke<string | null>('find_available_editor', { candidates })
}

export function openInEditor(terminalId: string, bin: string, args: string[]): Promise<void> {
  return invoke<void>('open_in_editor', { terminalId, bin, args })
}

/** Pass `terminalId` for a path that came from a pane, so its network rule applies. */
export function revealInFileManager(path: string, terminalId?: string): Promise<void> {
  return invoke<void>('reveal_in_file_manager', { path, terminalId })
}
