import {
  getRemoteInput, getRemoteScreen, getTerminalAgentId, getTerminalDraftInfo, getTerminalStatus,
} from '@/lib/terminal-registry'
import { collectLeaves } from '@/lib/layout-tree'
import { useAgentStateStore } from '@/store/agent-state-store'
import { useAppStore } from '@/store/app-store'
import { useTerminalTypingStore } from '@/store/terminal-typing-store'
import { appendInputLog } from '@/tauri/diagnostics'
import { hidden } from './clock'
import { DeliveryError } from './delivery-error'
import type { Refusal } from './lanes'
import { reasonCode } from './reason'
import type { Request } from './protocol'

/** Requests that enter something into a pane. Their refusals always name a
 * fixed reason to the phone and leave one line in the diagnostics folder. */
const INPUT_OPS = ['question.open', 'question.submit', 'prompt.send', 'slash.send', 'menu.key', 'queue.steer', 'draft.send', 'draft.clear', 'agent.interrupt', 'agent.answer',
  'attachment.upload'] as const
type InputOp = typeof INPUT_OPS[number]
export const isInput = (op: string): op is InputOp => (INPUT_OPS as readonly string[]).includes(op)

/** `lane`: the request never started or ran out of time (`lanes.ts`).
 * Reason codes, counts and flags only: never text, paths, titles or tokens. */
export function logRefusal(q: Request, error: unknown, lane?: Refusal) {
  try {
    if (!isInput(q.op)) return
    const { reason, check } = lane ? { reason: 'lane', check: lane } : error instanceof DeliveryError ? error
      : { reason: reasonCode(error) ?? 'gone', check: reasonCode(error) ? undefined : 'error' }
    const leaf = useAppStore.getState().workspaces
      .flatMap(w => collectLeaves(w.layout)).find(p => p.id === q.paneId)
    const tid = leaf?.terminalId
    const data: Record<string, string | number | boolean | null> = { op: q.op, reason, check: check ?? null }
    if (typeof q.text === 'string') {
      data.length = q.text.length
      data.lines = q.text.split('\n').length
    }
    if (q.anyway !== undefined) data.forced = true
    if (tid) {
      const now = Date.now()
      const state = useAgentStateStore.getState().byId[tid]
      const typing = useTerminalTypingStore.getState()
      const info = getTerminalDraftInfo(tid)
      const input = getRemoteInput(tid)
      const agent = getTerminalAgentId(tid)
      Object.assign(data, {
        pane: tid.slice(0, 8),
        agent: agent === 'claude-code' || agent === 'codex' ? agent : 'other',
        status: getTerminalStatus(tid).kind,
        state: state?.state ?? null, stateMs: state ? now - state.sinceMs : null,
        input: input?.input ?? null,
        field: !input ? null : !input.composer ? 'absent' : input.composer.empty ? 'empty' : 'text',
        screen: getRemoteScreen(tid)?.held?.kind ?? null,
        dirty: !!typing.dirty[tid], keyMs: typing.lastKeyAt[tid] ? now - typing.lastKeyAt[tid] : null,
        composing: !!info?.composing, bracketed: !!info?.bracketed,
        cols: input?.cols ?? null, hidden: hidden(),
      })
    }
    appendInputLog(JSON.stringify(data))
  } catch {
    // Diagnostics never change what the phone is told.
  }
}
