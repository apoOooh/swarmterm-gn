/** Only workspace structure and CLI session references cross this boundary. */
import { collectLeaves, type LayoutNode } from '@/lib/layout-tree'
import { KNOWN_SHELLS, type ShellId } from '@/lib/terminal-pref'
import { isValidSessionId } from '@/lib/resume-command'
import { templateById } from '@/lib/templates'
import { sanitizePaneName } from '@/lib/pane-address'
import { sanitizePaneColor, sanitizePaneIcon } from '@/lib/pane-identity'
import type { Workspace } from '@/store/app-store'
import type { AccountSelection } from '@/lib/agent-accounts'

export const SAVED_WORKSPACES_KEY = 'swarmterm-saved-workspaces'
export const MAX_SAVED_WORKSPACES = 24
export interface SavedLeaf {
  type: 'leaf'
  agentId: string
  accountId?: string
  poolId?: string
  shellId: ShellId
  cwd: string
  launchMode?: string
  worktreeBranch?: string
  sessionId?: string
  reportedThread?: { spawn: string; id: string }
  name?: string
  /** Pane identity icon + color (lib/pane-identity); re-sanitised on load. */
  icon?: string
  color?: string
  headerTint?: boolean
  /**
   * The pane's last runtime id: the key a pane that survived in the
   * terminal host (SWA-56) is reattached by. It is NOT the pane's MCP
   * bearer: `SWARMTERM_SESSION` is a separate per-spawn secret that is
   * never saved.
   */
  uploadOwner?: string
  terminalId?: string
}
/** Overrides for a saved pane that is reattached: the host, not the
 *  (possibly stale) snapshot, knows its current agent and folder. */
export interface ReattachLeaf {
  spawn?: string
  terminalId: string
  agentId?: string
  cwd?: string
  /** null identifies Default. Older hosts may not have recorded the owner. */
  accountId?: string | null
  sessionId?: string
  /** Native takeover pinned this generation and the saved session. */
  verifiedSession?: boolean
}
export type SavedNode = SavedLeaf | { type: 'split'; direction: 'horizontal' | 'vertical'; sizes: [number, number]; children: [SavedNode, SavedNode] }
/** `accountSelections`: the workspace's account choice for split panes. */
export interface SavedWorkspace { id: string; name: string; cwd: string; layout: SavedNode; worktreeMode: boolean; updatedAt: number; autoOpen?: number; accountSelections?: Record<string, AccountSelection>; normalBuildPriority?: true }
export interface SavedStorage { getItem: (key: string) => string | null; setItem: (key: string, value: string) => void }

// Keep frequent focus changes independent of the larger layout snapshots and
// of the pinned sessions exported to the pre-sign-in worker. Null is opt-out.
export const SESSION_KEY = 'swarmterm-workspace-session'
export interface WorkspaceSession { open: { id: string; focus: number }[]; activeId?: string }

// Runtime ids change on restore, but split traversal order is stable. Layouts
// are immutable, so switching workspaces need not walk every tree again.
const focusPositions = new WeakMap<LayoutNode, Map<string, number>>()
function focusPosition(w: Workspace): number {
  let positions = focusPositions.get(w.layout)
  if (!positions) {
    positions = new Map(collectLeaves(w.layout).map((pane, i) => [pane.id, i]))
    focusPositions.set(w.layout, positions)
  }
  return positions.get(w.focusedLeafId) ?? 0
}

export function captureSession(workspaces: Workspace[], activeWorkspaceId: string): WorkspaceSession {
  const activeId = workspaces.find(w => w.id === activeWorkspaceId)?.savedId
  const open = workspaces.flatMap(w => w.savedId ? [{ id: w.savedId, focus: focusPosition(w) }] : [])
  return { open, activeId }
}

export function readSession(storage: Pick<SavedStorage, 'getItem'>): WorkspaceSession | null {
  const raw = storage.getItem(SESSION_KEY)
  let value: unknown
  try { value = raw && JSON.parse(raw) } catch { return { open: [] } }
  if (!object(value) || value.version !== 1) return { open: [] }
  if (value.disabled === true) return null
  const open: WorkspaceSession['open'] = []
  const seen = new Set<string>()
  if (Array.isArray(value.open)) for (const w of value.open) {
    if (!object(w) || !text(w.id) || seen.has(w.id)) continue
    seen.add(w.id)
    const focus = typeof w.focus === 'number' && Number.isSafeInteger(w.focus) && w.focus >= 0 ? w.focus : 0
    open.push({ id: w.id, focus })
  }
  return { open, activeId: text(value.activeId) && seen.has(value.activeId) ? value.activeId : undefined }
}

export function storeSession(storage: Pick<SavedStorage, 'setItem'>, session: WorkspaceSession | null): void {
  storage.setItem(SESSION_KEY, JSON.stringify({ version: 1, ...(session ?? { disabled: true }) }))
}

function validSession(agent: string, id: string | undefined): string | undefined {
  return id && isValidSessionId(agent, id) ? id : undefined
}

/**
 * `paneIds`: keep each pane's `terminalId` as the reattach key (SWA-56). Only
 * while the terminal host is on: without it nothing can reattach, and the id
 * doubles as the pane's MCP bearer, so it is not stored for nothing.
 */
export function toSaved(ws: Workspace, shell: ShellId, now: number, paneIds = false): SavedWorkspace | undefined {
  if (!ws.savedId) return undefined
  const convert = (node: LayoutNode): SavedNode => {
    if (node.type === 'split') return { type: 'split', direction: node.direction, sizes: [...node.sizes], children: [convert(node.children[0]), convert(node.children[1])] }
    const agentId = node.agentId ?? 'terminal'
    return {
      type: 'leaf', agentId, shellId: node.shellId ?? shell, cwd: node.cwd ?? ws.cwd,
      ...(node.accountId ? { accountId: node.accountId } : {}),
      ...(node.poolId ? { poolId: node.poolId } : {}),
      ...(node.launchMode ? { launchMode: node.launchMode } : {}),
      ...(node.worktreeBranch ? { worktreeBranch: node.worktreeBranch } : {}),
      ...(node.name ? { name: node.name } : {}),
      ...(node.icon ? { icon: node.icon } : {}),
      ...(node.color ? { color: node.color } : {}),
      ...(node.headerTint && node.color ? { headerTint: true } : {}),
      ...(validOwner(node.uploadOwner ?? node.id) ? { uploadOwner: node.uploadOwner ?? node.id } : {}),
      ...(paneIds && validTerminalId(node.terminalId) ? { terminalId: node.terminalId } : {}),
      ...(paneIds && node.reportedThread && validOwner(node.reportedThread.spawn) &&
        validSession(agentId, node.reportedThread.id) && (node.unverifiedSession || node.sessionId === node.reportedThread.id)
        ? { reportedThread: node.reportedThread } : {}),
      ...(validSession(agentId, node.sessionId ?? node.resumeSessionId) ? { sessionId: validSession(agentId, node.sessionId ?? node.resumeSessionId) } : {})
    }
  }
  return { id: ws.savedId, name: ws.name, cwd: ws.cwd, layout: convert(ws.layout), worktreeMode: ws.worktreeMode, updatedAt: now, ...(ws.accountSelections ? { accountSelections: ws.accountSelections } : {}), ...(ws.normalBuildPriority ? { normalBuildPriority: true as const } : {}) }
}

function validOwner(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)
}

function validTerminalId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(id)
}

/** `reattach` names the saved panes still running in the terminal host. */
export function fromSaved(saved: SavedWorkspace, uid: () => string, reattach?: (leaf: SavedLeaf) => ReattachLeaf | undefined): Workspace {
  const convert = (node: SavedNode): LayoutNode => {
    if (node.type === 'split') return { type: 'split', id: uid(), direction: node.direction, sizes: [...node.sizes], children: [convert(node.children[0]), convert(node.children[1])] }
    const live = reattach?.(node)
    const savedAgent = templateById(node.agentId).id
    const agentId = live?.agentId ? templateById(live.agentId).id : savedAgent
    // A crash can land between a switch and the next saved snapshot. The
    // surviving process owns the pane. Never attach old pool/session state
    // to another owner, another folder, or an unverified legacy host.
    const accountId = live ? live.accountId ?? undefined : node.accountId
    // A pool belongs to the pane and its account, not to one conversation:
    // `/clear` or a copy for another login must not end automatic switching.
    const sameOwner = agentId === savedAgent && (!live || (live.accountId !== undefined &&
      accountId === node.accountId && live.cwd === node.cwd))
    const same = sameOwner && (!live?.sessionId || live.sessionId === node.sessionId)
    const savedSession = same ? validSession(agentId, node.sessionId) : undefined
    // An ordinary detached host knows the requested startup session at
    // most. Even an identical id cannot prove what a later /resume opened.
    // The pane waits for Claude's live record (session-proof) or its report.
    const unverified = live && (agentId === 'claude-code' || agentId === 'codex') &&
      (!live.verifiedSession || !savedSession || live.sessionId !== savedSession)
    const sessionId = unverified ? undefined : savedSession
    // A prior CLI report can supply a labeled transcript, never a live binding.
    const report = node.reportedThread
    const preview = unverified && report && live.terminalId === node.terminalId &&
      live.spawn === report.spawn && validOwner(report.spawn) && live.accountId !== undefined &&
      accountId === node.accountId && agentId === savedAgent && live.cwd === node.cwd &&
      (!node.sessionId || node.sessionId === report.id) && validSession(agentId, report.id)
    return {
      type: 'leaf', id: uid(), ...(validOwner(node.uploadOwner) ? { uploadOwner: node.uploadOwner } : {}),
      terminalId: live?.terminalId ?? uid(), agentId, accountId,
      ...(node.poolId && sameOwner && agentId === 'claude-code' ? { poolId: node.poolId } : {}),
      shellId: node.shellId, cwd: live?.cwd || node.cwd, launchMode: same ? node.launchMode : undefined,
      worktreeBranch: same ? node.worktreeBranch : undefined, ...(node.name ? { name: node.name } : {}),
      ...(node.icon ? { icon: node.icon } : {}), ...(node.color ? { color: node.color } : {}),
      ...(node.headerTint && node.color ? { headerTint: true } : {}),
      ...(preview ? { reportedThread: report } : {}),
      ...(unverified ? { unverifiedSession: true as const } : {}),
      ...(sessionId ? { resumeSessionId: sessionId, sessionId } : {})
    }
  }
  const layout = convert(saved.layout)
  return { id: uid(), savedId: saved.id, name: saved.name, cwd: saved.cwd, layout, focusedLeafId: collectLeaves(layout)[0].id, broadcastActive: false, broadcastLeafIds: [], worktreeMode: saved.worktreeMode, ...(saved.accountSelections ? { accountSelections: saved.accountSelections } : {}), ...(saved.normalBuildPriority ? { normalBuildPriority: true } : {}) }
}

function object(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function text(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0 && value.length <= 32768 }
/** Keeps only well-formed selections; a since-deleted account id is harmless
 *  (splitAccountFor ignores ids that match no profile). */
function parseSelections(value: unknown): Record<string, AccountSelection> | undefined {
  if (!object(value)) return undefined
  const kept: Record<string, AccountSelection> = {}
  for (const [agentId, selection] of Object.entries(value)) {
    if (agentId !== 'claude-code' && agentId !== 'codex' || !object(selection)) continue
    // Legacy round-robin selections (removed 2026-12-16) are dropped: Default.
    if (selection.mode === 'fixed' && text(selection.accountId)) kept[agentId] = { mode: 'fixed', accountId: selection.accountId }
    // Pools are Claude only (SWA-111 phase 1).
    else if (selection.mode === 'pool' && agentId === 'claude-code' && text(selection.poolId)) kept[agentId] = { mode: 'pool', poolId: selection.poolId }
  }
  return Object.keys(kept).length > 0 ? kept : undefined
}
function parseNode(value: unknown, depth = 0): SavedNode | undefined {
  if (!object(value) || depth > 64) return undefined
  if (value.type === 'leaf') {
    if (!text(value.agentId) || !text(value.cwd) || !KNOWN_SHELLS.some(s => s.id === value.shellId)) return undefined
    return { type: 'leaf', agentId: value.agentId, cwd: value.cwd, shellId: value.shellId as ShellId,
      ...(text(value.accountId) ? { accountId: value.accountId } : {}),
      ...(text(value.poolId) ? { poolId: value.poolId } : {}),
      ...(text(value.launchMode) ? { launchMode: value.launchMode } : {}),
      ...(text(value.worktreeBranch) ? { worktreeBranch: value.worktreeBranch } : {}),
      ...(typeof value.name === 'string' && sanitizePaneName(value.name) ? { name: sanitizePaneName(value.name) } : {}),
      ...(typeof value.icon === 'string' && sanitizePaneIcon(value.icon) ? { icon: sanitizePaneIcon(value.icon) } : {}),
      ...(typeof value.color === 'string' && sanitizePaneColor(value.color) ? { color: sanitizePaneColor(value.color) } : {}),
      ...(value.headerTint === true && typeof value.color === 'string' && sanitizePaneColor(value.color) ? { headerTint: true } : {}),
      ...(validOwner(value.uploadOwner) ? { uploadOwner: value.uploadOwner } : {}),
      ...(validTerminalId(value.terminalId) ? { terminalId: value.terminalId } : {}),
      ...(object(value.reportedThread) && validOwner(value.reportedThread.spawn) && text(value.reportedThread.id) &&
        isValidSessionId(value.agentId, value.reportedThread.id)
        ? { reportedThread: { spawn: value.reportedThread.spawn, id: value.reportedThread.id } } : {}),
      ...(text(value.sessionId) && isValidSessionId(value.agentId, value.sessionId) ? { sessionId: value.sessionId } : {}) }
  }
  if (value.type !== 'split' || !['horizontal', 'vertical'].includes(String(value.direction)) || !Array.isArray(value.sizes) || value.sizes.length !== 2 || !value.sizes.every(n => typeof n === 'number' && Number.isFinite(n) && n > 0) || !Array.isArray(value.children) || value.children.length !== 2) return undefined
  const a = parseNode(value.children[0], depth + 1), b = parseNode(value.children[1], depth + 1)
  return a && b ? { type: 'split', direction: value.direction as 'horizontal' | 'vertical', sizes: value.sizes as [number, number], children: [a, b] } : undefined
}

export function readSaved(storage: Pick<SavedStorage, 'getItem'>, session = readSession(storage), deploymentIds: string[] = []): SavedWorkspace[] {
  const raw = storage.getItem(SAVED_WORKSPACES_KEY)
  if (raw === null) return []
  let value: unknown
  try { value = JSON.parse(raw) } catch { return [] }
  if (object(value) && typeof value.version === 'number' && value.version > 1) throw new Error('Saved workspaces use a newer format. Update the app to save changes.')
  if (!object(value) || value.version !== 1 || !Array.isArray(value.workspaces)) return []
  const seen = new Set<string>()
  const list: SavedWorkspace[] = []
  for (const item of value.workspaces) {
    if (!object(item) || !text(item.id) || seen.has(item.id) || !text(item.name) || !text(item.cwd) || typeof item.worktreeMode !== 'boolean' || typeof item.updatedAt !== 'number' || !Number.isFinite(item.updatedAt)) continue
    const layout = parseNode(item.layout)
    if (!layout) continue
    seen.add(item.id)
    const autoOpen = typeof item.autoOpen === 'number' && Number.isInteger(item.autoOpen) && item.autoOpen >= 0 ? { autoOpen: item.autoOpen } : {}
    const accountSelections = parseSelections(item.accountSelections)
    list.push({ id: item.id, name: item.name, cwd: item.cwd, worktreeMode: item.worktreeMode, updatedAt: item.updatedAt, layout, ...autoOpen, ...(accountSelections ? { accountSelections } : {}), ...(item.normalBuildPriority === true ? { normalBuildPriority: true as const } : {}) })
  }
  return capSaved(list, new Set([...deploymentIds, ...(session?.open.map(w => w.id) ?? [])]))
}
/** Keep every pinned and open workspace, then fill any remaining history slots. */
function capSaved(list: SavedWorkspace[], open?: ReadonlySet<string>): SavedWorkspace[] {
  const sorted = [...list].sort((a, b) => b.updatedAt - a.updatedAt)
  const required = (w: SavedWorkspace) => w.autoOpen !== undefined || open?.has(w.id)
  const keep = new Set(sorted.filter(required))
  for (const w of sorted) {
    if (keep.size >= MAX_SAVED_WORKSPACES) break
    keep.add(w)
  }
  return sorted.filter(w => keep.has(w))
}
export function storeSaved(storage: Pick<SavedStorage, 'setItem'>, list: SavedWorkspace[]): void {
  storage.setItem(SAVED_WORKSPACES_KEY, JSON.stringify({ version: 1, workspaces: list }))
}
export function upsertSaved(list: SavedWorkspace[], entry: SavedWorkspace, open?: ReadonlySet<string>): SavedWorkspace[] {
  // Live snapshots (`toSaved`) don't know the startup flag; it belongs to the stored entry.
  const previous = list.find(w => w.id === entry.id)
  if (!('autoOpen' in entry) && previous?.autoOpen !== undefined) entry = { ...entry, autoOpen: previous.autoOpen }
  return capSaved([entry, ...list.filter(w => w.id !== entry.id)], open)
}

export const PIN_NEW_WORKSPACES_KEY = 'swarmterm-pin-new-workspaces'
export function readPinNew(storage: Pick<SavedStorage, 'getItem'>): boolean {
  try { return storage.getItem(PIN_NEW_WORKSPACES_KEY) === '1' } catch { return false }
}
export function storePinNew(storage: Pick<SavedStorage, 'setItem'>, on: boolean): void {
  storage.setItem(PIN_NEW_WORKSPACES_KEY, on ? '1' : '0')
}
/** Auto-pinning stops here: pinned entries are never evicted, so an unbounded pin set would defeat the saved-workspace cap. */
export const MAX_AUTO_PINNED = 8
/** A workspace seen for the first time (`seen` = ids stored or snapshotted this run, so an evicted or forgotten one is not "new") joins the end of the startup list. */
export function pinIfNew(list: SavedWorkspace[], entry: SavedWorkspace, seen: ReadonlySet<string> = new Set()): SavedWorkspace {
  if (seen.has(entry.id) || list.some(w => w.id === entry.id) || entry.autoOpen !== undefined) return entry
  const pinned = autoOpenList(list)
  if (pinned.length >= MAX_AUTO_PINNED) return entry
  return { ...entry, autoOpen: Math.max(-1, ...pinned.map(w => w.autoOpen!)) + 1 }
}

/** Explicit pins only. Also used for the pre-sign-in worker. */
export function autoOpenList(list: SavedWorkspace[]): SavedWorkspace[] {
  return list.filter(w => w.autoOpen !== undefined).sort((a, b) => a.autoOpen! - b.autoOpen!)
}

export function desktopStartup(list: SavedWorkspace[], session: WorkspaceSession | null): SavedWorkspace[] {
  const result = autoOpenList(list)
  const others = new Map(list.filter(w => w.autoOpen === undefined).map(w => [w.id, w]))
  for (const { id } of session?.open ?? []) {
    const saved = others.get(id)
    if (saved) result.push(saved)
    others.delete(id)
  }
  return result
}
function renumber(list: SavedWorkspace[], order: string[]): SavedWorkspace[] {
  return list.map(w => {
    const i = order.indexOf(w.id)
    if (i >= 0) return { ...w, autoOpen: i }
    const { autoOpen: _drop, ...rest } = w
    return rest
  })
}
export function setAutoOpen(list: SavedWorkspace[], id: string, on: boolean): SavedWorkspace[] {
  const order = autoOpenList(list).map(w => w.id).filter(x => x !== id)
  if (on && list.some(w => w.id === id)) order.push(id)
  return renumber(list, order)
}
export function moveAutoOpen(list: SavedWorkspace[], id: string, delta: -1 | 1): SavedWorkspace[] {
  const order = autoOpenList(list).map(w => w.id), i = order.indexOf(id), j = i + delta
  if (i < 0 || j < 0 || j >= order.length) return list
  ;[order[i], order[j]] = [order[j], order[i]]
  return renumber(list, order)
}
