/**
 * Admin policy (registry/GPO, `src-tauri/src/policy.rs`) as the renderer sees
 * it. Display only: every lock is enforced again in Rust at its point of
 * action, so these helpers just decide what to grey out and what to list.
 * Field names are in lockstep with `PolicyView` (camelCase serde).
 */
import type { Edition } from './edition'

export type EnvPolicyMode = 'default' | 'strict'

export interface AdminPolicy {
  disableBypassModes: boolean
  disableWarRoomExecute: boolean
  disableWarRoom: boolean
  disableWorktreeSpawn: boolean
  disableMcp: boolean
  disableRemoteControl: boolean
  disableCompanion: boolean
  disableModelDownload: boolean
  disableRoutineCommands: boolean
  disablePreviewBrowser: boolean
  /** SWA-88: blocked prompts are never put back masked. */
  disablePromptResubmit: boolean
  /** SWA-88: put back, never sent (Corp built-in). */
  disablePromptResubmitSend: boolean
  /** Local UI-hang dumps (SWA-85) are off and cannot be turned on. */
  disableHangDumps: boolean
  /** SWA-98: no team package fetch or install script run. */
  disableTeamPackage: boolean
  /** SWA-116: no account pools (Corp built-in). */
  disableAccountPool: boolean
  /** Set = the environment filter is forced on with at least this mode. */
  envPolicy: EnvPolicyMode | null
  envAllow: string[]
  /** Any value set. */
  locked: boolean
  /** Registry value names of the active policies. */
  active: string[]
  /** Edition the backend was built as. */
  edition: Edition
  /** Value names compiled into the edition (subset of what may be active). */
  builtIn: string[]
}

export const MANAGED_LABEL = 'Managed by your administrator'

export const UNMANAGED_POLICY: AdminPolicy = {
  disableBypassModes: false,
  disableWarRoomExecute: false,
  disableWarRoom: false,
  disableWorktreeSpawn: false,
  disableMcp: false,
  disableRemoteControl: false,
  disableCompanion: false,
  disableModelDownload: false,
  disableRoutineCommands: false,
  disablePreviewBrowser: false,
  disablePromptResubmit: false,
  disablePromptResubmitSend: false,
  disableHangDumps: false,
  disableTeamPackage: false,
  disableAccountPool: false,
  envPolicy: null,
  envAllow: [],
  locked: false,
  active: [],
  edition: 'standard',
  builtIn: []
}

const FLAGS = [
  'disableBypassModes',
  'disableWarRoomExecute',
  'disableWarRoom',
  'disableWorktreeSpawn',
  'disableMcp',
  'disableRemoteControl',
  'disableCompanion',
  'disableModelDownload',
  'disableRoutineCommands',
  'disablePreviewBrowser',
  'disablePromptResubmit',
  'disablePromptResubmitSend',
  'disableHangDumps',
  'disableTeamPackage',
  'disableAccountPool'
] as const

/** Field-wise validation of the IPC answer: only a literal `true` locks. A
 *  malformed answer reads as unmanaged, which is safe because Rust enforces
 *  regardless of what the UI shows. */
export function parseAdminPolicy(raw: unknown): AdminPolicy {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const out: AdminPolicy = { ...UNMANAGED_POLICY, envAllow: [], active: [], builtIn: [] }
  for (const f of FLAGS) out[f] = o[f] === true
  out.envPolicy = o.envPolicy === 'default' || o.envPolicy === 'strict' ? o.envPolicy : null
  out.envAllow = Array.isArray(o.envAllow) ? o.envAllow.filter((s): s is string => typeof s === 'string') : []
  out.active = Array.isArray(o.active) ? o.active.filter((s): s is string => typeof s === 'string') : []
  out.locked = out.active.length > 0
  out.edition = o.edition === 'corp' ? 'corp' : 'standard'
  out.builtIn = Array.isArray(o.builtIn) ? o.builtIn.filter((s): s is string => typeof s === 'string') : []
  return out
}

/** What each value does, for Settings → About's list. */
export const POLICY_DESCRIPTIONS: Record<string, string> = {
  DisableBypassModes: 'Bypass/YOLO launch modes are blocked',
  DisableWarRoomExecute: 'Agents cannot run prompts in other panes (War Room execute)',
  DisableWarRoom: 'The War Room is off',
  DisableWorktreeSpawn: 'Agents cannot spawn worktree workers',
  DisableMcp: 'The Swarmterm MCP server is off',
  DisableRemoteControl: 'Remote control is blocked',
  DisableCompanion: 'Voice companion install, updates and autostart are blocked',
  DisableModelDownload: 'Speech model downloads are blocked',
  DisableRoutineCommands: 'Command routines are blocked',
  DisablePreviewBrowser: 'The web preview is off',
  DisableHangDumps: 'Hang dumps are blocked',
  DisableTeamPackage: 'The team package is blocked',
  DisableAccountPool: 'Account pools are blocked',
  EnvPolicy: 'The environment filter is forced on',
  EnvAllow: 'Extra environment names are allowed by the administrator'
}

/** One line per active policy, in the order Rust reported them. */
export function describeActivePolicies(policy: AdminPolicy): string[] {
  return describeNames(policy, policy.active)
}

/** Active policies split by source: compiled into the edition vs. set by an
 *  administrator (a registry value repeating a built-in lock shows once, as
 *  built in, since removing it would change nothing). */
export function splitActivePolicies(policy: AdminPolicy): { builtIn: string[]; admin: string[] } {
  const builtIn = new Set(policy.builtIn)
  return {
    builtIn: describeNames(policy, policy.active.filter((n) => builtIn.has(n))),
    admin: describeNames(policy, policy.active.filter((n) => !builtIn.has(n)))
  }
}

function describeNames(policy: AdminPolicy, names: string[]): string[] {
  return names.map((name) => {
    const text = POLICY_DESCRIPTIONS[name] ?? name
    if (name === 'EnvPolicy' && policy.envPolicy) return `${text} (${policy.envPolicy})`
    if (name === 'EnvAllow') return `${text}: ${policy.envAllow.join(', ')}`
    return text
  })
}

/** Launch modes a user may pick: dangerous ones are locked under DisableBypassModes. */
export function isLaunchModeLocked(policy: AdminPolicy, dangerous: boolean): boolean {
  return dangerous && policy.disableBypassModes
}
