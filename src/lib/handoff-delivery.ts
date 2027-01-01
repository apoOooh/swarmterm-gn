/**
 * One-shot delivery of a handoff brief (SWA-22) into the new pane. Wiring
 * outside React like war-room-delivery: the dialog may close while a typing
 * hold is pending, and the brief must still arrive (or fail) exactly once.
 *
 * Same write path as every renderer-authored prompt: `deliverPromptToTerminal`
 * (sanitised, bracketed paste, no Enter) then `submitTerminalPrompt` as its own
 * later flush. Same hold rule as War Room deliveries (`deliveryHoldReason`):
 * agent working/blocked or the user typing in that pane holds the single
 * attempt; it is re-checked, never repeated. Before each write the pty
 * generation and status are compared with what the user confirmed against,
 * and right before paste and before Enter the agent process itself must be
 * proven alive (`isTerminalAgentAlive`), independent of the screen detector.
 */
import {
  deliverPromptToTerminal, getKeyEventCount, getRemoteInput, getTerminalDraftInfo,
  getTerminalGeneration, getTerminalSpawnId, getTerminalStatus, paneHasPromptDraft,
  resetTerminalInputSegment, submitTerminalPrompt
} from '@/lib/terminal-registry'
import { holdsPaste } from '@/lib/remote-input'
import { submitBlocker } from '@/lib/handoff-flow'
import { isTerminalAgentAlive, writeTerminalChecked } from '@/tauri/terminal'
import { NUDGE_IDLE_MS, deliveryHoldReason, type HoldReason } from '@/lib/war-room-nudge'
import { HOLD_RECHECK_MS, SUBMIT_DELAY_MS } from '@/lib/war-room-delivery'
import { useAgentStateStore } from '@/store/agent-state-store'
import { selectFocusedTerminalId, useAppStore } from '@/store/app-store'
import { useTerminalActivityStore } from '@/store/terminal-activity-store'
import { automationInputRevision, useTerminalTypingStore } from '@/store/terminal-typing-store'

export interface HandoffDeliveryCallbacks {
  held: (reason: HoldReason | undefined) => void
  delivered: (at: number) => void
  /** Body is in the prompt but Enter was withheld (see submitBlocker). */
  pasted: (reason: string) => void
  failed: (error: string) => void
  /** `beforePaste` returned null: nothing was written on purpose. */
  skipped?: () => void
}

export interface HandoffDeliveryOptions {
  /** Automatic pool messages require a proven, empty CLI message field,
   * exact readback and acknowledged writes pinned to the same spawn. */
  pool?: boolean
  /** Revalidate pool membership, session and cycle after each async gap. */
  valid?: () => boolean
  /** Last synchronous check before the first pool write. A false result
   *  withholds the paste. A write begun after this point can be ambiguous. */
  beforeWrite?: () => boolean
  /**
   * SWA-113: asked once, right before the paste, for the text to write
   * (the wrap-up notice is claimed from Rust at that moment, so the hook
   * path and this one never both deliver). `null` = write nothing.
   */
  beforePaste?: () => Promise<string | null>
}

function sameProcess(terminalId: string, generation: number | undefined): boolean {
  return getTerminalStatus(terminalId).kind === 'running' && getTerminalGeneration(terminalId) === generation
}

function agentState(terminalId: string) {
  return useAgentStateStore.getState().byId[terminalId]?.state
}

function holdReason(terminalId: string): HoldReason | null {
  const typing = useTerminalTypingStore.getState()
  return deliveryHoldReason(
    {
      focused: selectFocusedTerminalId(useAppStore.getState()) === terminalId,
      lastKeyAt: typing.lastKeyAt[terminalId],
      dirty: typing.dirty[terminalId] ?? false,
      agentState: useAgentStateStore.getState().byId[terminalId]?.state
    },
    Date.now()
  )
}

/**
 * Asks Rust whether the agent process still lives below the pane's shell.
 * The screen heuristics cannot tell a CLI that exited back to PowerShell from
 * an idle one; the process tree can. Errors count as "not alive".
 */
export type AgentLivenessProbe = (terminalId: string) => Promise<boolean>

const probeSafely = (probe: AgentLivenessProbe, terminalId: string): Promise<boolean> =>
  probe(terminalId).then(
    (alive) => alive === true,
    () => false
  )

const NOT_RUNNING = 'The agent in the new pane is not running; the brief was not sent.'

/** Starts the single attempt; the returned function cancels it if still pending. */
export function deliverHandoffBrief(
  terminalId: string,
  generation: number | undefined,
  text: string,
  cb: HandoffDeliveryCallbacks,
  probe: AgentLivenessProbe = isTerminalAgentAlive,
  opts: HandoffDeliveryOptions = {}
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let done = false
  const spawn = opts.pool ? getTerminalSpawnId(terminalId) : undefined
  const inputRevision = () => automationInputRevision(terminalId, getKeyEventCount(terminalId))
  const initialInput = opts.pool ? inputRevision() : undefined
  const deadline = Date.now() + 120_000
  let body = text
  let field: ReturnType<typeof getRemoteInput>
  let redrawUntil = 0
  // A freshly started CLI prints its banner first; wait for sustained output
  // quiet like a War Room nudge so the paste does not land mid-boot.
  let quietSince: number | undefined

  const finish = (fn: () => void): void => {
    if (done) return
    done = true
    fn()
  }

  const current = (): boolean =>
    sameProcess(terminalId, generation) && (opts.valid?.() ?? true) &&
    (!opts.pool || (generation !== undefined && !!spawn && spawn === getTerminalSpawnId(terminalId) &&
      initialInput === inputRevision() && Date.now() < deadline))

  // remoteInput returns 'message' only on an empty field or an exact
  // match for the supplied paste. A partial redraw, queue or dialog vetoes it.
  // In a narrow pane the notice is taller than the field, so its start is out
  // of view: accept what `holdsPaste` accepts for a message from the phone.
  const messageField = (pasted?: string) => {
    const info = getTerminalDraftInfo(terminalId)
    if (!info?.bracketed || info.composing) return
    const screen = getRemoteInput(terminalId, pasted)
    if (!screen || screen.menu || screen.queue ||
        screen.composer?.empty !== (pasted === undefined)) return
    const scrolled = screen.input === 'wait' && pasted !== undefined && !!screen.composer.scrolled && holdsPaste(screen.composer, pasted)
    if (screen.input !== 'message' && !scrolled) return
    if (field && ((!scrolled && field.context !== screen.context) || field.cols !== screen.cols)) return
    if (pasted === undefined && paneHasPromptDraft(terminalId)) return
    return screen
  }

  const stillValid = (): boolean => {
    if (done) return false
    if (!current()) {
      finish(() => cb.failed('The pane changed or timed out. Nothing was sent.'))
      return false
    }
    // Never paste into a plain shell: without an agent the brief's lines run as commands.
    const agent = agentState(terminalId)
    if (agent === undefined || agent === 'unknown') {
      finish(() => cb.failed(NOT_RUNNING))
      return false
    }
    return true
  }

  const submit = async (): Promise<void> => {
    timer = undefined
    if (done) return
    // Enter into a bare shell would run the pasted brief: prove the agent again.
    const alive = await probeSafely(probe, terminalId)
    if (done) return
    // Re-check everything the paste was gated on: the user may have typed
    // into the pasted prompt, or a permission prompt may have appeared —
    // Enter would then submit their text or approve the prompt.
    const blocker = alive
      ? submitBlocker({
          running: getTerminalStatus(terminalId).kind === 'running',
          generation: getTerminalGeneration(terminalId),
          expectedGeneration: generation,
          hold: holdReason(terminalId),
          agent: agentState(terminalId)
        })
      : 'the agent in the new pane is no longer running'
    if (blocker !== null || !current()) {
      finish(() => cb.pasted(blocker ?? 'The pane changed after the paste.'))
      return
    }
    if (opts.pool && spawn) {
      if (!messageField(body)) {
        // Only wait through an unchanged empty field. Never follow a
        // changed draft or a dialog, even if it later disappears.
        if (Date.now() < redrawUntil && messageField()) {
          timer = setTimeout(() => void submit(), 100)
          return
        }
        finish(() => cb.pasted('Could not verify the pasted message in the agent input.'))
        return
      }
      try {
        await writeTerminalChecked(terminalId, spawn, '\r')
      } catch (e) {
        finish(() => cb.pasted(String(e)))
        return
      }
    } else submitTerminalPrompt(terminalId)
    finish(() => cb.delivered(Date.now()))
  }

  const check = async (): Promise<void> => {
    timer = undefined
    if (done) return
    if (!stillValid()) return
    const reason = holdReason(terminalId)
    cb.held(reason ?? undefined)
    const now = Date.now()
    if (useTerminalActivityStore.getState().active[terminalId]) quietSince = undefined
    else quietSince ??= now
    if (reason !== null || quietSince === undefined || now - quietSince < NUDGE_IDLE_MS ||
        (opts.pool && !messageField())) {
      timer = setTimeout(() => void check(), HOLD_RECHECK_MS)
      return
    }
    // The agent may have exited after reporting its session; the screen then
    // looks idle. Only the process tree proves it is still there.
    const alive = await probeSafely(probe, terminalId)
    if (done) return // cancelled while probing
    if (!alive) {
      finish(() => cb.failed(NOT_RUNNING))
      return
    }
    // State may have moved during the probe round-trip.
    if (!stillValid()) return
    if (holdReason(terminalId) !== null || useTerminalActivityStore.getState().active[terminalId]) {
      quietSince = undefined
      timer = setTimeout(() => void check(), HOLD_RECHECK_MS)
      return
    }
    if (opts.pool) {
      field = messageField()
      if (!field) {
        finish(() => cb.failed('The agent input is no longer empty.'))
        return
      }
    }
    if (opts.beforePaste !== undefined) {
      let claimed: string | null
      try {
        claimed = await opts.beforePaste()
      } catch (e) {
        finish(() => cb.failed(String(e)))
        return
      }
      if (claimed === null) {
        finish(() => cb.skipped?.())
        return
      }
      if (!stillValid()) return
      const alive = await probeSafely(probe, terminalId)
      if (!stillValid()) return
      if (!alive || holdReason(terminalId) !== null || useTerminalActivityStore.getState().active[terminalId] ||
          (opts.pool && !messageField())) {
        finish(() => cb.failed('The pane changed while claiming the message. Nothing was sent.'))
        return
      }
      body = claimed
    }
    if (opts.pool && spawn) {
      // Pool messages are fixed single lines. Reject control characters
      // (including ESC and line breaks in a path) before framing.
      if (!body.trim() || /[\x00-\x1f\x7f-\x9f]/.test(body)) {
        finish(() => cb.failed('Invalid pool message.'))
        return
      }
      try {
        if (opts.beforeWrite && !opts.beforeWrite()) {
          finish(() => cb.failed('The pending message could not be released for delivery.'))
          return
        }
        resetTerminalInputSegment(terminalId)
        await writeTerminalChecked(terminalId, spawn, `\x1b[200~${body}\x1b[201~`)
      } catch (e) {
        finish(() => cb.failed(String(e)))
        return
      }
      if (done) return
      redrawUntil = Date.now() + 2500
    } else deliverPromptToTerminal(terminalId, body)
    timer = setTimeout(() => void submit(), SUBMIT_DELAY_MS)
  }

  timer = setTimeout(() => void check(), 0)
  return () => {
    if (done) return
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    done = true
  }
}
