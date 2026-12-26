import type { NewCenterEntry } from '@/lib/notification-center'

/**
 * Backend failures go to the notification center (the bell). They belong to
 * no pane, so each service gets a pseudo terminal id: the bell shows the
 * entry's detail as its subtitle and clicking it only marks it read (there is
 * no pane to reveal, see lib/notification-entry-view.ts), and a repeat failure replaces the unread entry
 * instead of stacking (addEntry dedupes by id + kind).
 */
export const MCP_ALERT_ID = 'backend:mcp'
export const VOICE_ALERT_ID = 'backend:voice'

export function mcpExitedEntry(reason: string, at: number): NewCenterEntry {
  return { kind: 'backend', terminalId: MCP_ALERT_ID, title: 'MCP server stopped', detail: reason, at }
}

export function voicePipeErrorEntry(payload: { message?: string } | null | undefined, at: number): NewCenterEntry {
  return { kind: 'backend', terminalId: VOICE_ALERT_ID, title: 'Voice input failed', detail: payload?.message ?? '', at }
}

export const INPUT_ALERT_ID = 'backend:input'
export const RESUBMIT_ALERT_ID = 'backend:resubmit'

/**
 * SWA-88: a masked prompt was put back but not sent, because the pane
 * already had an automatic send in the last 30 s. No pane id and no text:
 * the entry must not replace the agent's own attention entry, and the
 * masked prompt never goes into the bell.
 */
export function resubmitHeldEntry(at: number): NewCenterEntry {
  return {
    kind: 'backend',
    terminalId: RESUBMIT_ALERT_ID,
    title: 'Masked prompt not sent',
    detail: 'Inserted without Enter: only one automatic send per pane every 30 seconds. Check it and press Enter.',
    at
  }
}

export const CODEX_ISOLATION_ALERT_ID = 'backend:codex-isolation'

/**
 * SWA-102: Rust could not tell in time whether Codex supports `--no-daemon`
 * and started the pane without it (user decision 2026-11-16: start and warn).
 * Such a pane can die at Codex's shared daemon socket; restarting it retries.
 */
export function codexIsolationEntry(paneLabel: string, at: number): NewCenterEntry {
  return {
    kind: 'backend',
    terminalId: CODEX_ISOLATION_ALERT_ID,
    title: 'Codex started without isolation',
    detail: `${paneLabel}: the Codex version check did not answer in time. If the pane fails with a daemon socket error, restart it.`,
    at
  }
}

/**
 * A pane's pty input queue was full (the program stopped reading) and a write
 * was dropped. Not filed under the pane's own id: an `attention` entry there
 * would replace the agent's real "needs attention" entry.
 */
export function inputDroppedEntry(paneLabel: string, at: number): NewCenterEntry {
  return {
    kind: 'backend',
    terminalId: INPUT_ALERT_ID,
    title: 'Input dropped',
    detail: `${paneLabel} is not reading input; the last paste or keystrokes were not sent`,
    at
  }
}

export const BOOT_ALERT_ID = 'backend:remote-boot'
const BOOT_FINDINGS: Record<string, string> = {
  service: 'its Windows service is not installed. Run Set up Remote before sign-in again',
  'no-check': 'the daily check did not run. Restart Swarmterm; if it stays, run the setup again',
  elevated: 'it would run with administrator rights and refuses to',
  'switched-off': 'it is switched off by an administrator',
  pairing: 'no phone is paired',
  node: 'Node.js 24 or later was not found',
  gateway: 'the gateway did not answer',
  'terminal-host': 'terminals do not start in the background',
  worker: 'the background worker did not answer',
  installation: 'files of the installation are missing. Install Swarmterm again',
  'no-cli': 'neither Claude Code nor Codex starts in the background',
  login: 'no Claude Code or Codex account is signed in',
  files: 'the account list or setup file is damaged',
  sessions: 'some saved sessions would not open again',
  'cli:codex': 'Codex does not start in the background',
  'cli:claude-code': 'Claude Code does not start in the background',
}

/** The next restart would leave the phone without access, or with less. */
export function bootFindingsEntry(codes: string[], at: number): NewCenterEntry {
  const known = codes.map(code => BOOT_FINDINGS[code] ?? 'the check failed')
  return { kind: 'backend', terminalId: BOOT_ALERT_ID, title: 'Remote before sign-in needs attention', detail: 'After a restart: ' + [...new Set(known)].join('; ') + '.', at }
}

/** Minimum gap between two input-dropped alerts for the same pane. */
export const INPUT_ALERT_INTERVAL_MS = 5_000

/**
 * Per-pane throttle: a stuck pane rejects every keystroke, and each rejection
 * would otherwise re-add the bell entry. Returns whether to notify now.
 */
export function createInputDropThrottle(intervalMs = INPUT_ALERT_INTERVAL_MS): (terminalId: string, now: number) => boolean {
  const last = new Map<string, number>()
  return (terminalId, now) => {
    const prev = last.get(terminalId)
    if (prev !== undefined && now - prev < intervalMs) return false
    last.set(terminalId, now)
    return true
  }
}
