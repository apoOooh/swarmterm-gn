import { invoke } from '@tauri-apps/api/core'

export interface AgentAccount { id: string; agentId: 'claude-code' | 'codex'; name: string; configDir: string; aliasesDefault?: boolean }
export type SaveAgentAccount = Omit<AgentAccount, 'id' | 'configDir' | 'aliasesDefault'> & { id?: string; configDir?: string }
export const listAgentAccounts = (): Promise<AgentAccount[]> => invoke('list_agent_accounts')
export const saveAgentAccount = (account: SaveAgentAccount): Promise<AgentAccount> => invoke('save_agent_account', { account })
/** User labels for each agent's default profile; absent = "Default". */
export type DefaultAccountNames = Partial<Record<AgentAccount['agentId'], string>>
export const getDefaultAccountNames = (): Promise<DefaultAccountNames> => invoke('get_default_account_names')
/** An empty name clears the label. Resolves with the stored map. */
export const setDefaultAccountName = (agentId: AgentAccount['agentId'], name: string): Promise<DefaultAccountNames> =>
  invoke('set_default_account_name', { agentId, name })
export const deleteAgentAccount = (id: string): Promise<void> => invoke('delete_agent_account', { id })

/** Metadata only — Rust reads the CLI's credential file and never returns tokens. */
export interface AccountStatus {
  /** Non-secret local profile identity and credential write revision. */
  identity?: string
  revision?: string
  retryAfterMs?: number
  usageError?: string
  state: 'connected' | 'expired' | 'loggedOut'
  plan?: string | null
  email?: string | null
  usage?: { fiveHour?: { pct: number; resetsAt?: number | null } | null; sevenDay?: { pct: number; resetsAt?: number | null } | null; at: number } | null
}
/** `liveUsage`: also ask Claude's usage endpoint (account pools, SWA-123). */
export const getAccountStatus = (agentId: AgentAccount['agentId'], accountId?: string, liveUsage = false): Promise<AccountStatus> =>
  invoke('get_account_status', { agentId, accountId: accountId ?? null, liveUsage })

/** Account pools (SWA-112): ordered Claude profiles a pane rotates through.
 *  `members`: profile ids in order, `null` = the default profile. */
export interface AccountPool {
  id: string
  name: string
  provider: 'claude-code'
  members: (string | null)[]
  /** Independent thresholds for the five-hour and weekly windows. */
  threshold: number
  weeklyThreshold?: number
  whenExhausted: 'resume' | 'notify'
}
export type SaveAccountPool = Omit<AccountPool, 'id' | 'threshold' | 'whenExhausted'> &
  { expected?: AccountPool; id?: string; threshold?: number; whenExhausted?: AccountPool['whenExhausted'] }
/** `blocks`: account key (`''` = default profile) → blocked until (epoch ms). */
export interface AccountPoolFile { pools: AccountPool[]; blocks: Record<string, number> }
export const listAccountPools = (): Promise<AccountPoolFile> => invoke('list_account_pools')
export const saveAccountPool = ({ expected, ...pool }: SaveAccountPool): Promise<AccountPool> =>
  invoke('save_account_pool', { expected: expected ?? null, pool: { ...pool, id: pool.id ?? null, threshold: pool.threshold ?? null, whenExhausted: pool.whenExhausted ?? null } })
export const deleteAccountPool = (id: string, expected?: AccountPool): Promise<void> => invoke('delete_account_pool', { id, expected })
/** `until` absent clears the block. */
export const setAccountBlock = (accountId: string | undefined, until?: number, expectedIdentity?: string): Promise<void> =>
  invoke('set_account_block', { accountId: accountId ?? null, until: until ?? null, expectedIdentity: expectedIdentity ?? null })
