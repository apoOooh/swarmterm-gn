/**
 * Pool editor rules (SWA-116), pure so Settings → Accounts stays thin. The
 * draft is checked here first for a readable message; Rust checks the same
 * again on save (`account_pools.rs::valid_structure` + `check_members`), so
 * these rules must never be looser than that.
 */
import type { AccountPool } from '@/tauri/accounts'

/** Profile id, `null` = the default profile (as stored in the pool). */
export type PoolMember = string | null

export interface PoolDraft {
  expected?: AccountPool
  /** Absent = a new pool. */
  id?: string
  name: string
  members: PoolMember[]
  threshold: number
  weeklyThreshold: number
  whenExhausted: AccountPool['whenExhausted']
}

/** Mirrors `account_pools.rs`. */
export const POOL_NAME_MAX = 64
export const POOL_MEMBERS_MAX = 32
export const POOL_THRESHOLD_MIN = 50
export const POOL_THRESHOLD_MAX = 99
export const POOL_THRESHOLD_DEFAULT = 85
export const POOL_WEEKLY_THRESHOLD_DEFAULT = 95

export function newPoolDraft(): PoolDraft {
  return { name: '', members: [], threshold: POOL_THRESHOLD_DEFAULT, weeklyThreshold: POOL_WEEKLY_THRESHOLD_DEFAULT, whenExhausted: 'resume' }
}

export function draftFromPool(pool: AccountPool): PoolDraft {
  return { expected: pool, id: pool.id, name: pool.name, members: [...pool.members], threshold: pool.threshold,
    weeklyThreshold: pool.weeklyThreshold ?? POOL_WEEKLY_THRESHOLD_DEFAULT, whenExhausted: pool.whenExhausted }
}

/**
 * Accounts that may still be added: the default profile plus every Claude
 * Code profile, in that order, minus those already in the pool. Codex
 * profiles never qualify — a pane cannot resume a Claude session there.
 */
export function eligibleMembers(members: readonly PoolMember[], accounts: readonly { id: string; agentId: string; aliasesDefault?: boolean }[]): PoolMember[] {
  const all: PoolMember[] = [null, ...accounts.filter(a => a.agentId === 'claude-code' && !a.aliasesDefault).map(a => a.id)]
  return all.filter(m => !members.includes(m))
}

/** Moves the member at `index` by `delta` places; out of range = unchanged. */
export function moveMember(members: readonly PoolMember[], index: number, delta: -1 | 1): PoolMember[] {
  const to = index + delta
  if (index < 0 || index >= members.length || to < 0 || to >= members.length) return [...members]
  const next = [...members]
  ;[next[index], next[to]] = [next[to], next[index]]
  return next
}

export function addMember(members: readonly PoolMember[], member: PoolMember): PoolMember[] {
  return members.includes(member) || members.length >= POOL_MEMBERS_MAX ? [...members] : [...members, member]
}

export function removeMember(members: readonly PoolMember[], index: number): PoolMember[] {
  return members.filter((_, i) => i !== index)
}

const CONTROL = /\p{Cc}/u

/** `null` when the draft would save; otherwise the first problem, for the user. */
export function validateDraft(draft: PoolDraft, accounts: readonly { id: string; agentId: string; aliasesDefault?: boolean }[]): string | null {
  const name = draft.name.trim()
  if (name.length === 0) return 'Give the pool a name.'
  if ([...name].length > POOL_NAME_MAX) return `The name can have at most ${POOL_NAME_MAX} characters.`
  if (CONTROL.test(draft.name)) return 'The name contains a control character.'
  if (draft.members.length === 0) return 'Add at least one account.'
  if (draft.members.length > POOL_MEMBERS_MAX) return `A pool holds at most ${POOL_MEMBERS_MAX} accounts.`
  if (new Set(draft.members).size !== draft.members.length) return 'An account is in the pool twice.'
  for (const m of draft.members) {
    if (accounts.some(a => a.id === m && a.aliasesDefault)) return 'This profile uses the default account folder. Choose Default.'
    if (m !== null && !accounts.some(a => a.id === m && a.agentId === 'claude-code')) {
      return 'A pool member is not a Claude Code account.'
    }
  }
  for (const [label, value] of [['five-hour', draft.threshold], ['weekly', draft.weeklyThreshold]] as const) {
    if (!Number.isInteger(value) || value < POOL_THRESHOLD_MIN || value > POOL_THRESHOLD_MAX) {
      return `The ${label} threshold must be a whole number from ${POOL_THRESHOLD_MIN} to ${POOL_THRESHOLD_MAX}%.`
    }
  }
  if (draft.whenExhausted !== 'resume' && draft.whenExhausted !== 'notify') return 'Choose what happens when every account is used up.'
  return null
}

/** Shown before the first pool on the PC and the phone. Keep in step with the
 *  user guide's "Account pools" terms paragraph. */
export const POOL_RISK_TEXT = "Anthropic's usage policy may treat using several accounts to get around usage limits as a violation and suspend the accounts involved. Swarmterm only switches between accounts you added yourself; the risk is yours. Swarmterm checks usage for pooled profiles with Anthropic using each profile's access token, even without an open pane. Totals can include activity elsewhere and may be delayed."

/** localStorage key of the one-time terms-risk confirmation (first pool). */
export const POOL_RISK_ACK_KEY = 'swarmterm.accountPoolRiskAck'

export function poolRiskAcknowledged(storage: Pick<Storage, 'getItem'>): boolean {
  try { return storage.getItem(POOL_RISK_ACK_KEY) === '1' } catch { return false }
}

export function acknowledgePoolRisk(storage: Pick<Storage, 'setItem'>): void {
  try { storage.setItem(POOL_RISK_ACK_KEY, '1') } catch { /* private mode: asked again next time */ }
}
