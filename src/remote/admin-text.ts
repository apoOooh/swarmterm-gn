/** Shared by the phone page and the desktop. No imports from either side. */

/** The server's sudo reads at most this many bytes (`admin/session.rs`). */
export const MAX_PASSWORD_BYTES = 250

export type AdminRequest = {
  /** Good for one answer on this connection. Absent while one is being tried. */
  handle?: string
  /** For Deny, also while an answer is being tried. Older desktops omit it. */
  deny?: string
  label: string
  target: string
  /** The pinned host key, as compared when the server was added. */
  fingerprint: string
  /** Written by the agent. Plain text only. */
  reason: string
  pane: string
  idleMinutes: number
  attempts: number
  problem?: string
}
export type AdminSession = {
  handle: string
  label: string
  target: string
  pane: string
  idleMinutes: number
  /** Root commands started so far. */
  jobs: number
  ending?: true
}
/** Present on every PC that supports admin requests and has them switched on. */
export type RemoteAdmin = {
  request?: AdminRequest
  session?: AdminSession
  outcome?: { id: string; text: string }
}
export type AdminCommand = { handle: string; password?: string }

/** Why this text cannot be a password, or nothing. Never contains the text. */
export function passwordProblem(text: string): string | undefined {
  if (!text) return 'Enter the password.'
  // Never trimmed or normalised: spaces and any letters can belong to it.
  if (/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(text)) return 'Line breaks and control characters are not possible here.'
  if (new TextEncoder().encode(text).length > MAX_PASSWORD_BYTES) return 'This is longer than a sudo password can be here.'
}

const problems: Record<string, string> = {
  wrong: 'Wrong password, or this user may not use sudo.',
  plink: 'plink.exe could not be started. Remove the server and add it again in Settings on the PC.',
  network: 'The PC could not reach the server.',
  'host-key': 'The server showed a different host key than the one you confirmed. The password was not sent.',
  'ssh-key': 'The server did not accept an SSH key. Check that Pageant runs on the PC with your key.',
  prompt: 'The server asks for something other than a password. This is not supported.',
  sudo: 'sudo did not start the session on the server.',
  sudoer: 'This user may not use sudo on the server.',
  python: 'The server has no /usr/bin/python3.',
  busy: 'A sudo session is already open on this server.',
  timeout: 'The server did not answer in time.',
  lost: 'The connection to the server was lost.',
}
export const problemText = (code: string) => problems[code] ?? 'The session could not be opened.'

const outcomes: Record<string, string> = {
  denied: 'Admin request denied.',
  expired: 'Admin request expired.',
  cancelled: 'Admin request cancelled.',
  wrong: 'Admin request closed after three failed attempts.',
  failed: 'Admin request closed. The session could not be opened.',
  stop: 'Admin session ended.',
  idle: 'Admin session ended because it was not used.',
  max: 'Admin session ended after 12 hours.',
  lost: 'Admin session ended. The connection to the server was lost.',
}
export const outcomeText = (label: string, code: string) => label + ': ' + (outcomes[code] ?? 'Admin session ended.')

export const duration = (minutes: number) => minutes % 60 ? minutes + ' minutes' : minutes === 60 ? '1 hour' : minutes / 60 + ' hours'
export const passwordNote = 'The password goes to sudo on this server. SwarmTerm does not store it and the agent never sees it. ' +
  'Until the session ends, agents and programs of this user can run commands as root there.'
