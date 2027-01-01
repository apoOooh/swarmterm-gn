import {
  KEY_ENTER,
  hasSharePrompt,
  ownershipKey,
  readOwnershipDialog,
  readShareConsent,
  shareConsentKey,
  type TransferDialog
} from '@/lib/account-ownership-dialog'
import type { AutomationInputSource } from '@/store/terminal-typing-store'

/**
 * Answers Claude Code's "This session belongs to another account" dialog
 * once, after a subscription switch (see account-ownership-dialog.ts).
 *
 * The CLI shows it at start or only when the first message is sent in the
 * carried session, so the watch spans the generation the switch started
 * (up to `OWNERSHIP_WATCH_MS`), not a few seconds. It waits for the pane to
 * leave `fromGeneration`, pins the first new generation and its spawn id
 * (every key goes through `write_terminal_checked`, so a later respawn never
 * gets one), and stops for good when the generation changes again, the
 * dialog shows anything but a known copy menu, or the user presses a
 * key WHILE a dialog is open (they answer it themselves). Typing before the
 * dialog — the message that brings it up — does not count. One Enter per
 * dialog: "Copy to … and continue", then, for another organization only,
 * "Continue" on the share confirmation (user decision 2026-12-10).
 *
 * Only the carried session's dialog is answered: the CLI asks at start or
 * with the first message, so the watch ends with the first finished turn
 * (busy, then not), and before the first answer it ends when the pane moves
 * to another session (`/resume` of a conversation a third account started
 * would otherwise be copied and shared without the user choosing it). After
 * a change of session id the renderer cannot prove that the CLI is still
 * asking about this copy. Leave that confirmation to the user.
 */
export interface OwnershipAnswerDeps {
  generation: () => number | undefined
  spawnId: () => string | undefined
  live: () => Promise<boolean>
  /** Exact login and organization from the selected profile. */
  recipientMatches: (target: string) => Promise<boolean>
  /** The pane's current session id, as the hooks report it. */
  sessionId: () => string | undefined
  /** The agent works on a turn or waits for an answer. */
  busy: () => boolean
  /** Moves on every real keystroke in the pane (not on xterm's replies). */
  inputRev: () => number | undefined
  /** Category only. No payload, screen text or recipient in diagnostics. */
  inputSource?: () => AutomationInputSource
  screen: () => string
  write: (spawnId: string, data: string) => Promise<void>
  /** An Enter that lets the CLI copy the session is about to be written. The
   *  copy continues under a NEW session id on the same process. */
  copying?: (spawnId: string) => void
  sleep: (ms: number) => Promise<void>
  now: () => number
}

/** How long to look for the share confirmation after the first Enter; it
 *  comes only for another organization, so its absence is normal. */
export const CONSENT_WAIT_MS = 15_000

/** The dialogs in the order they come: "belongs to another account", then
 *  (other organization only) "Copy this session to …?". */
const STEPS: readonly { read: (screen: string, expected?: string) => TransferDialog | null; key: (d: TransferDialog) => string | null }[] = [
  { read: readOwnershipDialog, key: ownershipKey },
  { read: readShareConsent, key: shareConsentKey }
]

export type OwnershipAnswer =
  | { kind: 'answered'; keys: number; consent: boolean }
  | { kind: 'not-shown' }
  /** Why it gave up, for the dev log: no reason ever writes a key. */
  | {
      kind: 'stopped'
      reason: 'pane-gone' | 'respawned' | 'user-key' | 'cursor-below' | 'too-many-keys' | 'write-failed' | 'turn-ended' | 'session-changed' | 'dialog-changed'
      keys: number
      seen: boolean
      source?: AutomationInputSource
      step?: 'ownership' | 'consent'
      elapsedMs?: number
    }

export const OWNERSHIP_WATCH_MS = 60 * 60_000
const POLL_MS = 400
const SESSION_PROOF_WAIT_MS = 15_000
const MAX_KEYS = 6

export async function answerOwnershipDialog(
  fromGeneration: number | undefined,
  carriedSessionId: string,
  deps: OwnershipAnswerDeps
): Promise<OwnershipAnswer> {
  const start = deps.now()
  let pinned: { generation: number; spawnId: string } | undefined
  let step = 0
  let sawBusy = false
  // Keep the baseline across both dialogs. A key between them cancels consent.
  let shownRev: number | undefined
  let priorRev = deps.inputRev()
  let verified = false
  let proofDeadline: number | undefined
  let recipient: string | undefined
  let variant: TransferDialog['variant']
  let lastSelection: number | undefined
  let firstDoneAt: number | undefined
  let keys = 0
  const interrupted = (): OwnershipAnswer => ({
    kind: 'stopped', reason: 'user-key', keys, seen: true, source: deps.inputSource?.() ?? 'unknown',
    step: step === 0 ? 'ownership' : 'consent', elapsedMs: deps.now() - start
  })
  // Only an absent second step is optional. A stalled arrow, a first
  // dialog still on screen or a late warning needs manual attention.
  const withoutConsent = (screen: string): OwnershipAnswer =>
    lastSelection !== undefined || hasSharePrompt(screen) || readOwnershipDialog(screen, recipient)
      ? { kind: 'stopped', reason: 'dialog-changed', keys, seen: true }
      : { kind: 'answered', keys, consent: false }
  while (deps.now() - start < OWNERSHIP_WATCH_MS) {
    const generation = deps.generation()
    if (generation === undefined) return { kind: 'stopped', reason: 'pane-gone', keys, seen: shownRev !== undefined }
    if (fromGeneration === undefined || (generation !== fromGeneration && generation !== fromGeneration + 1)) {
      return { kind: 'stopped', reason: 'respawned', keys, seen: shownRev !== undefined }
    }
    if (generation !== fromGeneration || pinned !== undefined) {
      if (pinned === undefined) {
        const spawnId = deps.spawnId()
        if (spawnId !== undefined) pinned = { generation, spawnId }
      } else if (generation !== pinned.generation || deps.spawnId() !== pinned.spawnId) {
        return { kind: 'stopped', reason: 'respawned', keys, seen: shownRev !== undefined }
      }
    }
    if (pinned !== undefined) {
      const session = deps.sessionId()
      if (session === carriedSessionId) verified = true
      else if (session !== undefined || verified) {
        return { kind: 'stopped', reason: 'session-changed', keys, seen: shownRev !== undefined }
      }
      if (shownRev !== undefined && deps.inputRev() !== shownRev) return interrupted()
      const screen = deps.screen()
      if (firstDoneAt !== undefined && deps.now() - firstDoneAt > CONSENT_WAIT_MS) return withoutConsent(screen)
      if (proofDeadline !== undefined && deps.now() >= proofDeadline) {
        return { kind: 'stopped', reason: 'session-changed', keys, seen: true }
      }
      const dialog = STEPS[step].read(screen, recipient)
      if (dialog === null) {
        const seen = shownRev !== undefined
        if ((step === 0 && seen) || (step === 1 && (lastSelection !== undefined || hasSharePrompt(screen)))) {
          return { kind: 'stopped', reason: 'dialog-changed', keys, seen }
        }
        // A turn ran to its end without the dialog: the CLI never asks later.
        if (deps.busy()) sawBusy = true
        else if (sawBusy) {
          return step === 0 ? { kind: 'stopped', reason: 'turn-ended', keys, seen } : withoutConsent(screen)
        }
      } else {
        if (shownRev === undefined && deps.inputRev() !== priorRev) {
          return interrupted()
        }
        shownRev ??= deps.inputRev()
        if (recipient === undefined) {
          recipient = dialog.target
          variant = dialog.variant
        }
        // The confirmation may add or omit the organization. Allow one
        // change of presentation at the step boundary only. The native
        // check below verifies the new label against the same pinned UUIDs.
        if (step === 1 && lastSelection === undefined && recipient !== dialog.target) {
          const [short, full] = recipient.length < dialog.target.length ? [recipient, dialog.target] : [dialog.target, recipient]
          if (/^[^\s()]+@[^\s()]+$/.test(short) && full.startsWith(short + ' (') && full.endsWith(')')) {
            recipient = dialog.target
          }
        }
        if (step === 1 && lastSelection === undefined) variant = dialog.variant
        if (recipient !== dialog.target || shownRev === undefined || variant !== dialog.variant) {
          return { kind: 'stopped', reason: 'dialog-changed', keys, seen: true }
        }
        // Never repeat an arrow while the CLI is still drawing its response.
        if (lastSelection === dialog.selected) {
          await deps.sleep(POLL_MS)
          continue
        }
        const expected = lastSelection === undefined ? (step === 0 ? 0 : 1) : lastSelection + (step === 0 ? 1 : -1)
        if (dialog.selected !== expected) return { kind: 'stopped', reason: 'dialog-changed', keys, seen: true }
        // PTY output can beat the authenticated SessionStart event. Pin the
        // first menu, recipient and input revision while we wait. A requested
        // resume, even with a matching recipient, is never session proof.
        if (session !== carriedSessionId) {
          proofDeadline ??= deps.now() + SESSION_PROOF_WAIT_MS
          await deps.sleep(POLL_MS)
          continue
        }
        proofDeadline = undefined
        const key = STEPS[step].key(dialog)
        if (key === null) return { kind: 'stopped', reason: 'cursor-below', keys, seen: true }
        if (keys >= MAX_KEYS) return { kind: 'stopped', reason: 'too-many-keys', keys, seen: true }
        try {
          if (!await deps.recipientMatches(recipient)) {
            // Only before the first key, let the pinned profile disambiguate
            // a word hard-wrapped in both labels. Never change recipients later.
            const joined = keys === 0 ? readOwnershipDialog(screen, undefined, true)?.target : undefined
            if (!joined || joined === recipient || !await deps.recipientMatches(joined)) {
              return { kind: 'stopped', reason: 'dialog-changed', keys, seen: true }
            }
            recipient = joined
          }
          if (!await deps.live()) return { kind: 'stopped', reason: 'pane-gone', keys, seen: true }
          if (deps.generation() !== pinned.generation || deps.spawnId() !== pinned.spawnId) return { kind: 'stopped', reason: 'respawned', keys, seen: true }
          if (deps.inputRev() !== shownRev) return interrupted()
          if (deps.sessionId() !== session) return { kind: 'stopped', reason: 'session-changed', keys, seen: true }
          // A resize can reflow the text during either IPC call. Parse the
          // live frame again and require the very same menu and cursor.
          const current = STEPS[step].read(deps.screen(), recipient)
          if (!current || current.target !== recipient || current.selected !== dialog.selected || current.variant !== dialog.variant) {
            return { kind: 'stopped', reason: 'dialog-changed', keys, seen: true }
          }
          if (key === KEY_ENTER) deps.copying?.(pinned.spawnId)
          await deps.write(pinned.spawnId, key)
        } catch {
          return { kind: 'stopped', reason: 'write-failed', keys, seen: true }
        }
        keys++
        lastSelection = dialog.selected
        if (key === KEY_ENTER) {
          if (step === STEPS.length - 1) return { kind: 'answered', keys, consent: true }
          step++
          lastSelection = undefined
          firstDoneAt = deps.now()
        }
      }
    }
    if (pinned && shownRev === undefined) priorRev = deps.inputRev()
    await deps.sleep(POLL_MS)
  }
  return shownRev === undefined ? { kind: 'not-shown' } : { kind: 'stopped', reason: 'dialog-changed', keys, seen: true }
}
