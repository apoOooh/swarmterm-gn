import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

/**
 * Account pool wrap-up notice (SWA-113, `src-tauri/src/pool_wrapup.rs`).
 * Rust builds the handoff folder and the notice text; the renderer only
 * names the pane, its generation, session and cycle.
 */
export interface PoolWrapupArm {
  terminalId: string
  spawnId: string
  sessionId: string
  cycleKey: string
}

export const poolWrapupArm = (arm: PoolWrapupArm): Promise<{ handoffDir: string }> => invoke('pool_wrapup_arm', { ...arm })

/** The notice text for the prompt path, or `null` when the hook already
 *  delivered it (or the slot is gone): then nothing is written. */
export const poolWrapupClaim = (terminalId: string, spawnId: string, cycleKey: string): Promise<string | null> =>
  invoke('pool_wrapup_claim', { terminalId, spawnId, cycleKey })

export const poolWrapupDisarm = (terminalId: string): Promise<void> => invoke('pool_wrapup_disarm', { terminalId })

/** Lockstep with `pool_wrapup::PoolWrapupEvent` (serde camelCase). */
export interface PoolWrapupEvent {
  terminalId: string
  cycleKey: string
  via: 'hook'
  atMs: number
}

export const onPoolWrapup = (handler: (e: PoolWrapupEvent) => void): Promise<UnlistenFn> =>
  listen<PoolWrapupEvent>('pool:wrapup', (event) => handler(event.payload))
