import { isPlainShellPane } from '@/lib/templates'

export interface TerminalSize {
  cols: number
  rows: number
}

/**
 * Smallest size an agent CLI is asked to draw at. Below it the pane clips the
 * terminal instead. A pane split again and again ends up a few pixels wide,
 * and at xterm's own minimum of 2 columns no message field is recognisable,
 * so Remote refused every message until somebody widened the pane on the PC.
 *
 * 44 columns is the narrowest width at which `remote-input.ts` recognises
 * every known field and answerable question. Codex's question footer takes 43
 * and must fit in one row, one column is spare. A pane of the 2x5 grid on a
 * Full HD screen is just wider, so it is not clipped. At 10 rows Claude's multiline status can push the
 * upper rule and prompt off screen. Reserve a standard terminal height.
 */
export const MIN_AGENT_COLS = 44
export const MIN_AGENT_ROWS = 24

/** The size for xterm and the pty. `fit` is what the pane has room for, or
 * undefined while it has no layout: then `current` is only raised. Shells
 * wrap plain text at any width, so they follow the pane. */
export function terminalSize(fit: TerminalSize | undefined, current: TerminalSize, agentId?: string): TerminalSize {
  const { cols, rows } = fit && fit.cols > 0 && fit.rows > 0 ? fit : current
  if (agentId === undefined || isPlainShellPane(agentId)) return { cols, rows }
  return { cols: Math.max(MIN_AGENT_COLS, cols), rows: Math.max(MIN_AGENT_ROWS, rows) }
}
