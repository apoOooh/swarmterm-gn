import { useEffect } from 'react'
import { requestSwitch, switchHold, type DropReason, type PendingSwitch, type SourceDrop, type SwitchSnapshot } from '@/lib/account-switch'
import { runSwitch, type SwitchDeps, type SwitchOutcome } from '@/lib/account-switch-runner'
import { readResumeAfterSwitch, resumeEnv } from '@/lib/account-switch-prefs'
import { collectLeaves } from '@/lib/layout-tree'
import { poolBackgroundWork, runningSubagents } from '@/lib/subagent-count'
import { DEFAULT_TEMPLATE_ID } from '@/lib/templates'
import { getKeyEventCount, getRemoteInput, getRemoteScreen, getTerminalAccountId, getTerminalAgentId, getTerminalGeneration, getTerminalSpawnId, getTerminalStatus, isTerminalMounted, paneHasPromptDraft, readScreenText } from '@/lib/terminal-registry'
import { answerOwnershipDialog } from '@/lib/account-ownership-answer'
import { readOwnershipDialog, readShareConsent } from '@/lib/account-ownership-dialog'
import { devLog } from '@/lib/dev-log'
import { poolLog } from '@/tauri/diagnostics'
import { poolErrorClass, rotationLog, type PoolLogValue } from '@/lib/pool-log'
import { usePoolRotationStore } from '@/store/pool-rotation-store'
import { clearSessionTurns, noteSessionReported, noteSessionTurn, pruneSessionTurns, sessionUnused } from '@/lib/session-turns'
import { createSessionProofs } from '@/lib/session-proof'
import { ownDraft } from '@/lib/own-draft'
import { holdsPaste } from '@/lib/remote-input'
import { HOLD_RECHECK_MS } from '@/lib/war-room-delivery'
import { matchesClaudeRecipient, onAgentSession, terminalLiveSession, transferAgentSession } from '@/tauri/sessions'
import { isTerminalAgentAlive, terminalBackgroundWork, writeTerminalChecked } from '@/tauri/terminal'
import { onAgentHook, onAgentSubagent } from '@/tauri/agent-state'
import { useAgentStateStore } from '@/store/agent-state-store'
import { selectFocusedTerminalId, useAppStore } from '@/store/app-store'
import { useNotificationCenterStore } from '@/store/notification-center-store'
import { accountUsageKey } from '@/lib/account-usage'
import { refreshClaudeEventLogin, useAgentAccountsStore } from '@/store/agent-accounts-store'
import { useAccountPoolStore } from '@/store/account-pool-store'
import { usePendingSwitchStore } from '@/store/pending-switch-store'
import { useSubagentStore } from '@/store/subagent-store'
import { useTerminalTitleStore } from '@/store/terminal-title-store'
import { automationInputRevision, automationInputSource, useTerminalTypingStore } from '@/store/terminal-typing-store'
import { fixedRecovery } from './fixed-recovery'

/**
 * App side of subscription switches (SWA-110): the stores, the session copy
 * and the bell behind `lib/account-switch-runner`. A pick in the pane menu
 * always goes through the queue; an idle pane is simply switched on the
 * immediate tick, so the direct and the queued switch are one path.
 */

function findPane(terminalId: string) {
  for (const w of useAppStore.getState().workspaces) {
    const leaf = collectLeaves(w.layout).find((l) => l.terminalId === terminalId)
    if (leaf) return { ...leaf, cwd: leaf.cwd ?? w.cwd }
  }
  return undefined
}

/** Only our own unsent pool notice is in the message field, or what clearing
 *  it from the phone left of it. */
function holdsOwnNotice(terminalId: string): boolean {
  // Phone and dictation writes only mark the pane dirty.
  if (useTerminalTypingStore.getState().dirty[terminalId]) return false
  const body = ownDraft(terminalId, getTerminalSpawnId(terminalId), automationInputRevision(terminalId, getKeyEventCount(terminalId)))
  if (body === undefined) return false
  const field = getRemoteInput(terminalId, body)
  if (!field?.composer || field.composer.empty || field.queue || field.menu) return false
  if (holdsPaste(field.composer, body)) return true
  // Clearing removes rows from the end. Unless the start is out of view, the
  // rest is therefore a prefix; any other fragment may be the user's.
  const bare = (text: string) => text.replace(/\s/g, '')
  const rest = bare(field.composer.text)
  return rest !== '' && (field.composer.scrolled ? bare(body).includes(rest) : bare(body).startsWith(rest))
}

/** Exported for tests. */
export function snapshot(terminalId: string): SwitchSnapshot {
  const typing = useTerminalTypingStore.getState()
  const agent = useAgentStateStore.getState().byId[terminalId]
  const input = getRemoteInput(terminalId)
  const screen = getRemoteScreen(terminalId)
  return {
    dialog: !!(input?.input === 'answer' || input?.menu || screen?.requestedAt !== undefined || screen?.held || screen?.menu || screen?.codeEntry),
    liveComposer: !!input?.composer?.empty && !input.queue && input.input === 'message',
    retry: input?.retry === true,
    agentState: agent?.state,
    agentSinceMs: agent?.sinceMs,
    focused: selectFocusedTerminalId(useAppStore.getState()) === terminalId,
    lastKeyAt: typing.lastKeyAt[terminalId],
    dirty: typing.dirty[terminalId] ?? false,
    draft: !!input?.queue || ((input?.composer?.empty === false || paneHasPromptDraft(terminalId)) && !holdsOwnNotice(terminalId)),
    subagents: runningSubagents(useSubagentStore.getState().byId[terminalId], getTerminalGeneration(terminalId), Date.now()),
    mounted: isTerminalMounted(terminalId)
  }
}

const notify = (terminalId: string, title: string): void =>
  useNotificationCenterStore.getState().add({
    kind: 'backend',
    terminalId,
    title,
    detail: useTerminalTitleStore.getState().titles[terminalId] ?? '',
    at: Date.now()
  })

function switchBinding(agent: string, from?: string, to?: string, poolId?: string) {
  const { accounts, statuses } = useAgentAccountsStore.getState()
  const directory = (id?: string) => id === undefined ? null :
    accounts.find(a => a.id === id && a.agentId === agent)?.configDir ?? null
  return {
    profiles: { from: directory(from), to: directory(to) },
    expectedPool: poolId ? useAccountPoolStore.getState().pools.find(p => p.id === poolId) : undefined,
    fromIdentity: statuses[accountUsageKey(agent, from)]?.identity,
    toIdentity: statuses[accountUsageKey(agent, to)]?.identity,
  }
}

export const accountSwitchDeps: SwitchDeps = {
  now: () => Date.now(),
  pane: (terminalId) => {
    const leaf = findPane(terminalId)
    if (!leaf || leaf.unverifiedSession) return undefined
    return {
      leafId: leaf.id,
      agentId: leaf.agentId ?? DEFAULT_TEMPLATE_ID,
      sessionId: leaf.sessionId ?? leaf.resumeSessionId,
      accountId: leaf.accountId,
      cwd: leaf.cwd,
      spawnId: getTerminalSpawnId(terminalId),
      generation: getTerminalGeneration(terminalId)
    }
  },
  snapshot,
  revision: (id) => JSON.stringify([useAgentStateStore.getState().byId[id]?.sinceMs,
    useTerminalTypingStore.getState().inputRev[id], useSubagentStore.getState().byId[id]]),
  background: async p => {
    if (!p.spawnId || p.agentId !== 'claude-code') return null
    const commands = await terminalBackgroundWork(p.terminalId, p.spawnId)
    if (commands === null) return null
    return poolBackgroundWork({
      commands, generation: p.generation, now: Date.now(), limited: poolLimitedCheck?.(p) ?? false,
      agent: useSubagentStore.getState().byId[p.terminalId],
      retry: getRemoteInput(p.terminalId)?.retry,
      screen: readScreenText(p.terminalId, true),
    })
  },
  current: (p) => usePendingSwitchStore.getState().byId[p.terminalId] === p,
  bindingValid: p => {
    const expected = p.binding
    if (!expected || useAgentAccountsStore.getState().error !== null) return false
    const id = p.joinPoolId ?? p.poolId
    const current = switchBinding(p.agentId, p.from, p.to, id)
    return (!id || (!!expected.expectedPool && JSON.stringify(current.expectedPool) === JSON.stringify(expected.expectedPool))) &&
      current.profiles.from === expected.profiles?.from && current.profiles.to === expected.profiles?.to &&
      (!expected.fromIdentity || current.fromIdentity === expected.fromIdentity) &&
      (!expected.toIdentity || current.toIdentity === expected.toIdentity)
  },
  transfer: transferAgentSession,
  // A resumed conversation had turns, whatever this process reported so far.
  unused: (p) => p.agentId === 'claude-code' && findPane(p.terminalId)?.resumeSessionId !== p.sessionId &&
    sessionUnused(p.terminalId, getTerminalSpawnId(p.terminalId), p.sessionId),
  apply: (p, carried) => {
    // The env must be in place before the leaf changes: the pane's respawn
    // effect runs on that change and takes it.
    const env = resumeEnv(readResumeAfterSwitch(window.localStorage), p.agentId, carried)
    usePendingSwitchStore.getState().setRespawnEnv(p.terminalId, env)
    const fromGeneration = getTerminalGeneration(p.terminalId)
    if (env && p.source === 'user' && !p.joinPoolId && poolLimitedCheck?.(p)) recovery.start(p)
    // Record the outcome BEFORE the leaf changes. The respawn runs in a
    // microtask and resets the detector; a rotation still in `waiting-idle`
    // would then see the pane on another account and discard the finished
    // switch: no log line, no notification, no continue prompt.
    settle(p, carried ? { kind: 'switched' } : { kind: 'switched', fresh: true })
    useAppStore.getState().setPaneAccount(p.leafId, p.to, carried)
    // Same opt-out as the resume thresholds: "ask" leaves every question to the user.
    // A login first discovered after the transfer cannot stand in for the
    // recipient approved when the switch was requested.
    if (env !== undefined && p.binding?.toIdentity) {
      void answerOwnership(p.terminalId, fromGeneration, p.sessionId, p.to, p.binding.toIdentity)
    }
  },
  targetOk: (p) => poolTargetCheck?.(p) ?? false,
  limited: (p) => poolLimitedCheck?.(p) ?? false,
  interrupted: p => p.source === 'user' && !!poolLimitedCheck?.(p),
  boundWaived: (p, hold) => {
    if (boundLogged.has(p)) return
    boundLogged.add(p)
    poolLog(p.terminalId, 'bound-reached', { hold })
  }
}

/** SWA-123 follow-up: the pool runtime says whether a pool switch leaves a
 *  hard-limited or blocked account (`waiveHolds`); unset = never. */
let poolLimitedCheck: ((p: PendingSwitch) => boolean) | undefined

/** Is this queued pool switch limited (`waiveHolds`)? For the pool chip. */
export function isPoolSwitchLimited(p: PendingSwitch): boolean {
  return p.source === 'pool' && (poolLimitedCheck?.(p) ?? false)
}

export function setPoolLimitedCheck(fn: ((p: PendingSwitch) => boolean) | undefined): void {
  poolLimitedCheck = fn
}

/** Pool switches whose bound was already logged. */
const boundLogged = new WeakSet<PendingSwitch>()

/** SWA-114: the pool rotation runtime decides whether a pool target is
 *  still usable (it owns the pool lookup); fail closed while unmounted. */
let poolTargetCheck: ((p: PendingSwitch) => boolean | SourceDrop) | undefined

export function setPoolTargetCheck(fn: typeof poolTargetCheck): void {
  poolTargetCheck = fn
}

// A resume request and the old leaf's session id are not evidence of
// what the new PTY opened. Only its own authenticated hook can tell us.
const observingOwner = new Map<string, (spawn: string, session: string) => void>()

/** Claude copies a session of another login under a new id. Only our own
 *  answer to its dialog, on the same process and soon after, ties that id to
 *  the carried session: a `/clear` looks the same from outside. */
const COPY_WAIT_MS = 30_000
/** The resumed CLI reports its session before it draws the dialog. */
const DIALOG_GRACE_MS = 3_000
const copies = new Map<string, { spawnId: string; from: string; until: number; revision: number }>()
const recovery = fixedRecovery(findPane, sessionCopyPending)
type SessionCopyObserver = (terminalId: string, spawnId: string, from: string, to: string) => void
let copyObserver: SessionCopyObserver | undefined

export function setSessionCopyObserver(fn: SessionCopyObserver | undefined): void {
  copyObserver = fn
}

/** May the resumed CLI still move to a copy of the session? Yes while the
 *  dialog may yet come, while it is on screen (whoever answers it), and from
 *  our answer until the CLI names the copy. */
export function sessionCopyPending(terminalId: string, resumedAt: number): boolean {
  if (Date.now() - resumedAt < DIALOG_GRACE_MS) return true
  const screen = readScreenText(terminalId, true)
  if (readOwnershipDialog(screen) !== null || readShareConsent(screen) !== null) return true
  const c = copies.get(terminalId)
  return c !== undefined && Date.now() < c.until && c.spawnId === getTerminalSpawnId(terminalId)
}

function noteSessionCopy(terminalId: string, spawnId: string, sessionId: string): string | undefined {
  const c = copies.get(terminalId)
  if (c === undefined || (c.spawnId === spawnId && c.from === sessionId)) return
  copies.delete(terminalId)
  if (c.spawnId === spawnId && Date.now() < c.until &&
      c.revision === automationInputRevision(terminalId, getKeyEventCount(terminalId))) {
    copyObserver?.(terminalId, spawnId, c.from, sessionId)
    return c.from
  }
}

function answerOwnership(terminalId: string, fromGeneration: number | undefined, sessionId: string, accountId: string | undefined, expected: string): Promise<void> {
  let observed: { spawn: string; session: string } | undefined
  let requestedCopy = false
  const observe = (spawn: string, session: string): void => {
    if (fromGeneration === undefined || getTerminalGeneration(terminalId) !== fromGeneration + 1) return
    // A different session revokes approval even if the pane switches back.
    if (!observed || observed.session === sessionId) observed = { spawn, session }
  }
  observingOwner.set(terminalId, observe)
  return answerOwnershipDialog(fromGeneration, sessionId, {
    generation: () => getTerminalGeneration(terminalId),
    spawnId: () => getTerminalSpawnId(terminalId),
    sessionId: () => {
      const leaf = findPane(terminalId)
      if (observingOwner.get(terminalId) !== observe || !observed ||
          observed.spawn !== getTerminalSpawnId(terminalId)) return undefined
      return leaf?.sessionId === sessionId ? observed.session : leaf?.sessionId
    },
    busy: () => {
      const state = useAgentStateStore.getState().byId[terminalId]?.state
      return state === 'working' || state === 'blocked'
    },
    inputRev: () => automationInputRevision(terminalId, getKeyEventCount(terminalId)),
    inputSource: () => automationInputSource(terminalId),
    screen: () => readScreenText(terminalId, true),
    recipientMatches: (target) => matchesClaudeRecipient(accountId, target, expected),
    live: async () => {
      if (!await isTerminalAgentAlive(terminalId).catch(() => false)) return false
      const leaf = findPane(terminalId)
      return leaf?.agentId === 'claude-code' && leaf.accountId === accountId && getTerminalStatus(terminalId).kind === 'running' &&
        getTerminalAgentId(terminalId) === leaf.agentId && getTerminalAccountId(terminalId) === accountId
    },
    write: (spawnId, data) => writeTerminalChecked(terminalId, spawnId, data),
    copying: (spawnId) => {
      requestedCopy = true
      copies.set(terminalId, { spawnId, from: sessionId, until: Date.now() + COPY_WAIT_MS,
        revision: automationInputRevision(terminalId, getKeyEventCount(terminalId)) })
      recovery.copying(terminalId, spawnId)
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: Date.now
  }).then((outcome) => {
    if (observingOwner.get(terminalId) === observe && outcome.kind === 'stopped' && outcome.seen &&
        !(outcome.reason === 'session-changed' && requestedCopy)) {
      copies.delete(terminalId)
      recovery.interrupt(terminalId, true)
    }
    devLog('account-switch.ownership', { terminalId, fromGeneration, ...outcome })
    poolLog(terminalId, 'ownership', { ...outcome })
  })
    .finally(() => {
      if (observingOwner.get(terminalId) === observe) observingOwner.delete(terminalId)
    })
}

/** Drops nobody needs to hear about: the pane is gone or already there. */
const QUIET_DROPS: ReadonlySet<DropReason> = new Set(['closed', 'done', 'cancelled'])

const DROP_COPY: Record<DropReason, string> = {
  closed: '',
  done: '',
  'agent-changed': 'the pane now runs another agent',
  'session-changed': 'the pane now runs another conversation',
  restarted: 'the pane was restarted',
  'account-changed': 'the subscription was changed meanwhile',
  'target-unavailable': 'the target account is no longer available',
  'remote-authorization-lost': 'the remote approval expired or was revoked',
  'source-reset': 'the source account is resetting',
  outdated: 'the source account no longer meets the rotation criteria',
  cancelled: ''
}

const running = new Set<string>()

/** SWA-111: the pool rotation runtime hears every outcome of a pool switch
 *  (and owns its wording); the generic bell copy below is for user picks. */
type PoolSwitchObserver = (p: PendingSwitch, outcome: SwitchOutcome) => void
let poolObserver: PoolSwitchObserver | undefined

export function setPoolSwitchObserver(fn: PoolSwitchObserver | undefined): void {
  poolObserver = fn
}

function abandonJoin(p: PendingSwitch): void {
  if (p.joinPoolId !== undefined && findPane(p.terminalId)?.poolId === p.joinPoolId)
    useAppStore.getState().setPanePool(p.leafId, undefined)
}

function settle(p: PendingSwitch, outcome: SwitchOutcome, protectWork = false): void {
  const store = usePendingSwitchStore.getState()
  // A pick during the copy replaced or cancelled this switch: its outcome is stale.
  if (store.byId[p.terminalId] !== p) return
  logOutcome(p, outcome, store.hold[p.terminalId] ?? null)
  if (outcome.kind === 'held') {
    // Replace the object on a job change so stale desktop clicks and
    // phone revisions cannot approve a different set of commands.
    if (p.backgroundRevision !== outcome.backgroundRevision || p.backgroundApproval || (protectWork && !p.backgroundRequired)) {
      store.queue({ ...p, backgroundRequired: p.backgroundRequired || protectWork || !!outcome.backgroundRevision,
        backgroundRevision: outcome.backgroundRevision, backgroundApproval: undefined }, outcome.hold)
    } else store.setHold(p.terminalId, outcome.hold)
    if (p.source === 'pool') poolObserver?.(p, outcome)
    return
  }
  if (p.source === 'pool' && poolObserver !== undefined) {
    if (outcome.kind === 'failed') store.fail(p.terminalId, outcome.error)
    else if (outcome.kind !== 'stale') store.drop(p.terminalId)
    poolObserver(p, outcome)
    return
  }
  switch (outcome.kind) {
    case 'switched':
      store.drop(p.terminalId)
      // Joining on another account is a user pick. Give the pool the
      // same pre-respawn edge for a carried, interrupted conversation.
      if (p.joinPoolId && !outcome.fresh) poolObserver?.(p, outcome)
      return
    case 'dropped':
      store.drop(p.terminalId)
      if (outcome.reason !== 'done') abandonJoin(p)
      if (!QUIET_DROPS.has(outcome.reason)) notify(p.terminalId, `Queued subscription switch cancelled: ${DROP_COPY[outcome.reason]}.`)
      return
    case 'failed':
      store.fail(p.terminalId, outcome.error)
      abandonJoin(p)
      notify(p.terminalId, `Could not move the session to the other subscription: ${outcome.error}`)
      return
    case 'stale':
      return
  }
}

/** Release-build trail of every switch (diagnostics/pool-rotation.log), the
 *  user's own picks included, or a pane changes account without a trace:
 *  hold CHANGES only, so the 2 s recheck does not flood it. */
function logOutcome(p: PendingSwitch, outcome: SwitchOutcome, prevHold: string | null): void {
  const by: Record<string, PoolLogValue> = p.source === 'user' ? { source: 'user' } : rotationLog(usePoolRotationStore.getState().get(p.terminalId))
  switch (outcome.kind) {
    case 'held':
      if (outcome.hold !== prevHold) poolLog(p.terminalId, 'held', { hold: outcome.hold, ...by })
      return
    case 'switched':
      poolLog(p.terminalId, 'switched', { waitedS: Math.round((Date.now() - p.queuedAt) / 1000), ...(outcome.fresh ? { fresh: true } : {}), ...by })
      return
    case 'dropped':
      poolLog(p.terminalId, 'dropped', { reason: outcome.reason, ...by })
      return
    case 'failed':
      poolLog(p.terminalId, 'failed', { error: poolErrorClass(outcome.error), ...by })
      return
    case 'stale':
      return
  }
}

async function attempt(p: PendingSwitch): Promise<void> {
  if (running.has(p.terminalId)) return
  running.add(p.terminalId)
  try {
    const protectWork = !!accountSwitchDeps.interrupted?.(p)
    if (p.source === 'user' && !p.remote && p.agentId === 'claude-code' && p.binding &&
        (!p.binding.fromIdentity || (!p.binding.toIdentity && readResumeAfterSwitch(window.localStorage) === 'full'))) {
      // Share the local read with a concurrent limit event. Bind both
      // profiles before copying and never retarget an existing pin.
      const source = !p.binding.fromIdentity
      const profile = source ? p.from : p.to
      await refreshClaudeEventLogin(profile)
      // Let a limit waiting on the same read register its cutoff first,
      // including when the desktop selection initiated the read.
      await Promise.resolve()
      if (accountSwitchDeps.current(p)) {
        const login = useAgentAccountsStore.getState().statuses[accountUsageKey(p.agentId, profile)]
        if (!accountSwitchDeps.bindingValid?.(p) || login?.state !== 'connected' || !login.identity) {
          settle(p, { kind: 'failed', error: 'Could not verify the login. Check the account and try again.' })
          return
        }
        usePendingSwitchStore.getState().queue({ ...p, backgroundRequired: p.backgroundRequired || protectWork,
          binding: { ...p.binding, [source ? 'fromIdentity' : 'toIdentity']: login.identity } }, 'settling')
      }
    } else {
      const outcome = await runSwitch(p, accountSwitchDeps)
      if (accountSwitchDeps.current(p)) {
        settle(p, outcome, protectWork || !!accountSwitchDeps.interrupted?.(p))
        return
      }
    }
  } finally {
    running.delete(p.terminalId)
  }
  // A pick during this attempt queued a new switch; it was skipped while we
  // held the pane, so try it now rather than a recheck interval later.
  const next = usePendingSwitchStore.getState().byId[p.terminalId]
  if (next !== undefined && next !== p) void attempt(next)
}

export function tickAccountSwitches(): void {
  for (const p of Object.values(usePendingSwitchStore.getState().byId)) void attempt(p)
}

/**
 * A pick in a pane's subscription menu. Panes without a conversation to carry
 * (plain shells, agents without resumable sessions, a fresh pane) just
 * restart on the new subscription, as before.
 */
export function requestAccountSwitch(terminalId: string, to: string | undefined, remote?: PendingSwitch['remote'], joinPoolId?: string): void {
  const leaf = findPane(terminalId)
  if (!leaf) return
  const store = usePendingSwitchStore.getState()
  const agentId = leaf.agentId ?? DEFAULT_TEMPLATE_ID
  const sessionId = leaf.sessionId ?? leaf.resumeSessionId
  const pending = store.byId[terminalId]
  if (leaf.unverifiedSession) {
    if (leaf.accountId === to) return
    if (joinPoolId !== undefined) useAppStore.getState().setPanePool(leaf.id, undefined)
    const reason = 'Wait for the running agent to report its current conversation before switching accounts.'
    poolLog(terminalId, 'failed', { error: 'not-ready', source: 'user' })
    store.fail(terminalId, reason)
    notify(terminalId, reason)
    return
  }
  if (!sessionId || (agentId !== 'claude-code' && agentId !== 'codex')) {
    if (leaf.accountId === to) return
    // A missing session can also mean the CLI has not yet reported a turn.
    // Do not restart underneath a question, draft, or active user input.
    if (remote || joinPoolId !== undefined || switchHold(snapshot(terminalId), Date.now()) !== null) {
      if (joinPoolId !== undefined) useAppStore.getState().setPanePool(leaf.id, undefined)
      const reason = 'Wait for the pane to be idle with an empty input or start a conversation before switching.'
      poolLog(terminalId, 'failed', { error: 'not-ready', source: 'user' })
      store.fail(terminalId, reason)
      notify(terminalId, reason)
      return
    }
    if (pending) {
      logOutcome(pending, { kind: 'dropped', reason: 'cancelled' }, null)
      store.drop(terminalId)
    }
    store.dismissError(terminalId)
    store.setRespawnEnv(terminalId, undefined)
    poolLog(terminalId, 'switched', { waitedS: 0, fresh: true, source: 'user' })
    useAppStore.getState().setPaneAccount(leaf.id, to)
    return
  }
  const hold = switchHold(snapshot(terminalId), Date.now())
  const request = requestSwitch({ current: leaf.accountId, to, pending, hold })
  if (request.kind === 'noop') return
  if (request.kind === 'cancel') {
    cancelAccountSwitch(terminalId)
    return
  }
  store.queue(
    {
      terminalId,
      leafId: leaf.id,
      agentId,
      sessionId,
      generation: getTerminalGeneration(terminalId),
      from: leaf.accountId,
      to,
      source: 'user',
      binding: switchBinding(agentId, leaf.accountId, to, joinPoolId),
      joinPoolId,
      cwd: leaf.cwd,
      spawnId: getTerminalSpawnId(terminalId),
      remote,
      queuedAt: Date.now()
    },
    hold
  )
  poolLog(terminalId, 'queued', { hold, source: 'user' })
  tickAccountSwitches()
}

/**
 * SWA-111: a rotation queued by the account pool. Same queue and runner as
 * a pick (never a second path), never replacing a
 * switch the user queued; a later user pick replaces it as usual. Returns
 * whether it was queued.
 */
export function requestPoolSwitch(terminalId: string, to: string | undefined, continuePrompt?: string): boolean {
  const leaf = findPane(terminalId)
  if (!leaf) return false
  const agentId = leaf.agentId ?? DEFAULT_TEMPLATE_ID
  const sessionId = leaf.sessionId ?? leaf.resumeSessionId
  if (leaf.unverifiedSession || agentId !== 'claude-code' || !sessionId || !leaf.poolId) return false
  const store = usePendingSwitchStore.getState()
  const pending = store.byId[terminalId]
  if (pending !== undefined && pending.source === 'user') return false
  if (leaf.accountId === to) return false
  store.queue(
    {
      terminalId,
      leafId: leaf.id,
      agentId,
      sessionId,
      generation: getTerminalGeneration(terminalId),
      from: leaf.accountId,
      to,
      source: 'pool',
      binding: switchBinding(agentId, leaf.accountId, to, leaf.poolId),
      poolId: leaf.poolId,
      cwd: leaf.cwd,
      spawnId: getTerminalSpawnId(terminalId),
      continuePrompt,
      queuedAt: Date.now()
    },
    switchHold(snapshot(terminalId), Date.now())
  )
  poolLog(terminalId, 'queued', { hold: usePendingSwitchStore.getState().hold[terminalId] ?? null, ...rotationLog(usePoolRotationStore.getState().get(terminalId)) })
  tickAccountSwitches()
  return true
}

/** The user cancels the queued switch. A pool switch must also end its
 *  rotation cycle, or the pool would queue the same move again on its next
 *  tick: the observer hears it like any other outcome (one path). An attempt
 *  in flight settles as stale (`settle` sees the switch gone). */
export function cancelAccountSwitch(terminalId: string): void {
  const store = usePendingSwitchStore.getState()
  const p = store.byId[terminalId]
  store.drop(terminalId)
  if (p) {
    logOutcome(p, { kind: 'dropped', reason: 'cancelled' }, null)
    abandonJoin(p)
  }
  if (p?.source === 'pool') {
    poolObserver?.(p, { kind: 'dropped', reason: 'cancelled' })
  }
}

/** "Switch now" accepts the specific risk shown in the menu. Recheck
 *  both the input revision and any live work before switching. */
export function switchNowForced(terminalId: string, hold: 'draft' | 'typing' | 'subagents' | 'background', expected: PendingSwitch | undefined): void {
  const store = usePendingSwitchStore.getState()
  const p = store.byId[terminalId]
  if (p === undefined || p !== expected || store.hold[terminalId] !== hold) return
  if (hold === 'background') {
    if (!canApproveBackground(p)) return
  } else if (switchHold(snapshot(terminalId), Date.now()) !== hold) return
  const revision = () => {
    const typing = useTerminalTypingStore.getState()
    return JSON.stringify([typing.inputRev[terminalId], typing.lastKeyAt[terminalId], getKeyEventCount(terminalId),
      useAgentStateStore.getState().byId[terminalId]?.sinceMs, useSubagentStore.getState().byId[terminalId]])
  }
  const accepted = revision()
  const valid = () => revision() === accepted
  store.queue(hold === 'background' ? { ...p, backgroundApproval: valid } : { ...p, force: { hold, valid } }, hold)
  tickAccountSwitches()
}

function canApproveBackground(p: PendingSwitch): boolean {
  const pool = p.source === 'pool' ? p.poolId : p.joinPoolId
  return (pool !== undefined || p.source === 'user') && pool === findPane(p.terminalId)?.poolId &&
    !!p.backgroundRevision && !p.backgroundApproval
}

// A phone may override exactly the hold displayed when it confirmed. The
// pool remains in control of the move even if remote approval expires.
export function confirmRemoteSwitch(p: PendingSwitch, remote: NonNullable<PendingSwitch['remote']>): boolean {
  const store = usePendingSwitchStore.getState()
  if (store.byId[p.terminalId] !== p || p.force ||
      !remote.allowHold || store.hold[p.terminalId] !== remote.allowHold ||
      (p.remote && !p.remote.authorized()) || !remote.authorized()) return false
  if (remote.allowHold === 'background') {
    if (!canApproveBackground(p)) return false
    store.queue({ ...p, backgroundApproval: remote.authorized }, remote.allowHold)
  } else {
    if (p.source !== 'user') return false
    store.queue({ ...p, remote }, remote.allowHold)
  }
  tickAccountSwitches()
  return true
}

/** Panes that outlived the last app instance get their conversation back
 *  from Claude's own live record, not only with the next message. */
const sessionProofs = createSessionProofs({
  now: Date.now,
  targets: () => useAppStore.getState().workspaces.flatMap(w => collectLeaves(w.layout)).flatMap(leaf => {
    const { terminalId, agentId, accountId } = leaf
    const spawnId = getTerminalSpawnId(terminalId)
    return leaf.unverifiedSession && agentId === 'claude-code' && spawnId && getTerminalStatus(terminalId).kind === 'running' &&
      getTerminalAgentId(terminalId) === agentId && getTerminalAccountId(terminalId) === accountId
      ? [{ terminalId, spawnId, agentId, accountId }] : []
  }),
  lookup: t => terminalLiveSession(t.terminalId, t.spawnId, t.accountId),
  record: (t, sessionId) => useAppStore.getState().recordPaneSession(t.terminalId, t.agentId, sessionId, t.spawnId)
})

/** Mount once in App: subagent edges in, and a re-check of every queued
 *  switch on a short timer and whenever an agent changes state. */
export function useAccountSwitchScheduler(): void {
  useEffect(() => {
    const unlisten = onAgentSubagent((e) => {
      const generation = getTerminalGeneration(e.terminalId)
      if (generation === undefined || e.spawnId !== getTerminalSpawnId(e.terminalId) || getTerminalStatus(e.terminalId).kind !== 'running') return
      useSubagentStore.getState().note(e.terminalId, { generation, edge: e.edge }, e.atMs)
    })
    // Release a queued pick as soon as the last agent stops or the pane
    // reports a verified hard limit. Both transfer gates still apply.
    const unsubscribeSubagents = useSubagentStore.subscribe((cur, prev) => {
      for (const p of Object.values(usePendingSwitchStore.getState().byId)) {
        if (cur.byId[p.terminalId] !== prev.byId[p.terminalId]) void attempt(p)
      }
    })
    // The first `working` hook of a session is its first turn (session-turns).
    const unlistenHook = onAgentHook((e) => {
      if (e.signal === 'working') noteSessionTurn(e.terminalId)
    })
    // Only a different session ends the old one's subagents (subagent-store).
    const unlistenSession = onAgentSession((e) => {
      if (e.spawnId === getTerminalSpawnId(e.terminalId) && getTerminalStatus(e.terminalId).kind === 'running') {
        if (e.fresh) observingOwner.delete(e.terminalId)
        else if (e.agentId === 'claude-code') observingOwner.get(e.terminalId)?.(e.spawnId, e.sessionId)
        noteSessionReported(e.terminalId, e.spawnId, e.sessionId, e.agentId === 'claude-code' && e.fresh === true)
        if (e.fresh) copies.delete(e.terminalId)
        if (e.fresh || e.prompt) recovery.interrupt(e.terminalId)
        const from = noteSessionCopy(e.terminalId, e.spawnId, e.sessionId)
        if (e.agentId === 'claude-code') recovery.session(e.terminalId, e.spawnId, e.sessionId, from)
        useSubagentStore.getState().noteSession(e.terminalId, e.sessionId)
      }
    })
    const timer = window.setInterval(() => {
      for (const id of copies.keys()) if (!findPane(id)) copies.delete(id)
      pruneSessionTurns((id) => findPane(id) !== undefined)
      void sessionProofs.tick()
      recovery.tick()
      tickAccountSwitches()
    }, HOLD_RECHECK_MS)
    // Only state changes of panes with a queued switch re-run the gate (it
    // reads the screen for a draft); everything else waits for the timer.
    const unsubscribe = useAgentStateStore.subscribe((cur, prev) => {
      for (const id of Object.keys(usePendingSwitchStore.getState().recovery)) {
        if (cur.byId[id] !== prev.byId[id] && cur.byId[id]?.state === 'working') recovery.interrupt(id)
      }
      for (const p of Object.values(usePendingSwitchStore.getState().byId)) {
        if (cur.byId[p.terminalId] !== prev.byId[p.terminalId]) void attempt(p)
      }
    })
    return () => {
      window.clearInterval(timer)
      unsubscribe()
      unsubscribeSubagents()
      observingOwner.clear()
      recovery.clear()
      copies.clear()
      clearSessionTurns()
      void unlisten.then((fn) => fn())
      void unlistenSession.then((fn) => fn())
      void unlistenHook.then((fn) => fn())
    }
  }, [])
}
