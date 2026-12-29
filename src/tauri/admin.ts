import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

/** In lockstep with `Snapshot` in `src-tauri/src/admin/mod.rs`. */
export type AdminSnapshot = {
  locked: boolean
  /** The saved servers were read. Until then nothing can be changed. */
  loaded: boolean
  enabled: boolean
  servers: { label: string; target: string; fingerprint: string; plink: string }[]
  request: {
    id: string
    /** Null while an answer is being tried. */
    ticket: string | null
    label: string
    target: string
    fingerprint: string
    reason: string
    pane: string
    idleMinutes: number
    attempts: number
    problem: string | null
  } | null
  session: {
    id: string
    label: string
    target: string
    pane: string
    idleMinutes: number
    openedMs: number
    jobs: number
    ending: boolean
  } | null
  outcome: { id: string; label: string; code: string } | null
}

export const adminState = (): Promise<AdminSnapshot> => invoke('admin_state')

/** The password is the raw body: no JSON, so it can never be part of an
 * argument error. The bytes are wiped here as soon as Tauri has taken them. */
export async function adminAnswer(request: string, ticket: string, password: string): Promise<void> {
  const body = new TextEncoder().encode(password)
  try {
    await invoke('admin_answer', body, { headers: { 'x-admin-request': request, 'x-admin-ticket': ticket } })
  } finally {
    body.fill(0)
  }
}

export const adminDeny = (request: string): Promise<void> => invoke('admin_deny', { request })
export const adminEnd = (session: string): Promise<void> => invoke('admin_end', { session })
export const adminEnable = (enabled: boolean): Promise<void> => invoke('admin_enable', { enabled })
export const adminProbe = (user: string, host: string, port: number): Promise<{ fingerprint: string; plink: string }> =>
  invoke('admin_probe', { user, host, port })
export const adminServerAdd = (label: string, fingerprint: string): Promise<void> =>
  invoke('admin_server_add', { label, fingerprint })
export const adminServerRemove = (label: string): Promise<void> => invoke('admin_server_remove', { label })
export const onAdminChanged = (changed: () => void): Promise<() => void> => listen('admin:changed', changed)
