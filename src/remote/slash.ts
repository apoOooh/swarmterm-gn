import { supported, type LaunchAgent } from './protocol'

type Option = {
  command: string
  hint: string
  alias?: string
  confirm?: { title: string; detail: string; action: string }
}

const objective = '/goal <objective>'
const clear = {
  command: '/goal clear', hint: 'Remove the active goal',
  confirm: { title: 'Clear goal?', detail: 'Remove the active goal from this conversation.', action: 'Clear goal' },
}
const catalog: Record<LaunchAgent['agent'], readonly Option[]> = {
  codex: [
    { command: objective, hint: 'Set a goal · May send a message on newer CLIs' },
    {
      command: '/goal', hint: 'Goal status or persistent mode',
      // Codex can alias bare /goal to /persistent when that feature is available.
      confirm: {
        title: 'Send /goal?', action: 'Send /goal',
        detail: 'Depending on the Codex version, this opens goal status or changes persistent mode.',
      },
    },
    { command: '/goal pause', hint: 'Pause the current goal' },
    { command: '/goal resume', hint: 'Resume work on the goal' },
    clear,
    {
      command: '/persistent', hint: 'Change persistent mode', alias: '/persistence',
      confirm: {
        title: 'Change persistent mode?', action: 'Change mode',
        detail: 'Send /persistent to Codex. The agent may continue working across turns.',
      },
    },
    { command: '/compact', hint: 'Summarize context' },
    { command: '/diff', hint: 'Show changes' },
  ],
  'claude-code': [
    { command: objective, hint: 'Work until a condition is met' },
    { command: '/goal', hint: 'Check goal status' },
    clear,
    { command: '/context', hint: 'Show context usage' },
    { command: '/cost', hint: 'Show session cost' },
  ],
}

export function slashOptions(agent: string, search: string) {
  const query = search.toLowerCase()
  return supported(agent) ? catalog[agent].filter(o =>
    o.command.startsWith(query) || o.alias?.startsWith(query) || o.hint.toLowerCase().includes(query.slice(1))) : []
}

// Search is intentionally fuzzy. The wire grammar is exact. Reserve provider
// aliases (including Claude's alternate clear spellings) even as objectives.
export function parseSlash(agent: string, text: unknown): Option | undefined {
  if (!supported(agent) || typeof text !== 'string' || text.length > 1000 ||
      text !== text.trim() || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text)) return
  const options = catalog[agent]
  const exact = options.find(o => o.command === text && o.command !== objective)
  if (exact) return exact
  if (!text.startsWith('/goal ')) return
  const arg = text.slice(6)
  if (/^[\s/!]|^(?:<objective>|clear|pause|resume|edit|status|stop|off|reset|none|cancel)$/i.test(arg)) return
  return options.find(o => o.command === objective)
}
