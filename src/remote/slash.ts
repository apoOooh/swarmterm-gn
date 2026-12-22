import { supported, type CliCatalog, type CliCommand, type LaunchAgent } from './protocol'

export type Consent = { title: string; detail: string; action: string }
export type SlashCommand = { text: string; confirm?: Consent }

const objective = '/goal <objective>'

// Shown until the CLI has reported its own list, and next to that list for
// commands it only knows interactively. These are suggestions. They never
// decide what may be sent. Codex has no way to report its commands (0.179).
const claude = `
/model|Switch model
/effort|Set the model's effort level
/config|Open settings
/permissions|Manage allow and deny tool permission rules
/compact|Free up context by summarizing the conversation so far
/clear|Start a new session with empty context
/context|Show what fills the context
/cost|Show session cost
/usage|Show session cost, plan usage and activity
${objective}|Work until a condition is met
/goal|Check goal status
/goal clear|Remove the active goal
/plan|Write a new plan, or open the last one
/resume|Resume a previous session
/rewind|Restore earlier code, conversation, or both
/branch|Branch the current conversation at this point
/btw|Ask a side question without interrupting Claude
/diff|Show uncommitted changes
/status|Show version, account, model and MCP servers
/tasks|View and manage background work
/mcp|Manage MCP servers
/memory|Edit CLAUDE.md files and memory settings
/skills|List available skills
/hooks|View hook configurations
/plugin|Manage Claude Code plugins
/add-dir|Add a working directory
/cd|Move this session to a new working directory
/output-style|List output styles or switch to one
/fast|Toggle fast mode
/theme|Change the theme
/statusline|Set up the status line
/export|Export this session
/rename|Rename the current conversation
/ide|Manage IDE integrations
/keybindings|Open your keyboard shortcuts file
/privacy-settings|View and update your privacy settings
/help|Show help and available commands
/login|Sign in with your Anthropic account
/logout|Sign out from your Anthropic account
/exit|Exit the CLI`
const codex = `
/model|Choose model and reasoning effort
/permissions|Choose what Codex is allowed to do
/config|Configure Codex preferences
${objective}|Set a goal · May send a message on newer CLIs
/goal|Goal status or persistent mode
/goal pause|Pause the current goal
/goal resume|Resume work on the goal
/goal clear|Remove the active goal
/persistent|Change persistent mode
/plan|Switch to Plan mode
/compact|Summarize context
/diff|Show changes
/review|Review current changes and find issues
/status|Show session configuration and token usage
/usage|View account usage
/fast|Toggle fast mode
/skills|Browse skills
/mcp|List MCP tools
/plugins|Browse plugins
/hooks|View and manage lifecycle hooks
/memories|Configure memory use and generation
/experimental|Toggle experimental features
/approve|Approve one retry of a recent auto-review denial
/init|Create an AGENTS.md file
/recap|Summarize the current conversation now
/side|Start a side conversation
/subagents|Switch between this session's subagents
/new|Start a new chat
/clear|Clear the terminal and start a new chat
/resume|Resume a saved chat
/fork|Fork the current chat
/rename|Rename the current thread
/archive|Archive this session
/delete|Permanently delete this session
/worktree|Start or continue in a new worktree
/cd|Change the working directory
/pwd|Show the working directory
/copy|Copy the last response
/export|Export the conversation as Markdown
/statusline|Configure the status line
/title|Configure the terminal title
/theme|Choose a syntax highlighting theme
/keymap|Remap shortcuts
/warnings|View retained warnings
/ps|List background terminals
/stop|Stop all background terminals
/logout|Log out of Codex
/exit|Exit Codex`

const aliases: Record<string, string> = { '/persistent': '/persistence', '/exit': '/quit', '/new': '/reset' }
function suggestions(list: string): CliCommand[] {
  return list.trim().split('\n').map(row => {
    const [command, hint] = row.split('|')
    const alias = aliases[command]
    return { command, hint, ...(alias ? { aliases: [alias] } : {}) }
  })
}
const catalog: Record<LaunchAgent['agent'], CliCommand[]> = {
  codex: suggestions(codex), 'claude-code': suggestions(claude),
}

/** Reported entries first in their own words, then the remaining suggestions. */
export function slashOptions(agent: string, search: string, reported: readonly CliCommand[] = []) {
  if (!supported(agent)) return []
  const known = new Set(reported.flatMap(o => [o.command, ...(o.aliases ?? [])]))
  // Two folders can hold a skill of the same name.
  const all = [...new Map([...reported, ...catalog[agent].filter(o => !known.has(o.command))]
    .map(o => [o.command, o] as const)).values()]
  const query = search.trim().toLowerCase()
  const word = query.slice(1)
  if (!word) return all
  const rank = (o: CliCommand) => {
    const names = [o.command, ...(o.aliases ?? [])].map(name => name.toLowerCase())
    if (names.some(name => name.slice(1).startsWith(word))) return 0
    if (names.some(name => name.includes(word))) return 1
    return o.hint.toLowerCase().includes(word) ? 2 : 3
  }
  return all.map(o => [rank(o), o] as const).filter(([n]) => n < 3)
    .sort(([a], [b]) => a - b).map(([, o]) => o)
}

/** Values the CLI reported for `/model` and `/effort`, once one is typed. */
export function argumentOptions(catalog: CliCatalog | undefined, draft: string): CliCommand[] {
  const [, name, value] = /^\/(model|effort) +(\S*)$/.exec(draft) ?? []
  if (!name || !catalog) return []
  const rows = name === 'model' ? catalog.models.map(m => ({ command: '/model ' + m.value, hint: m.name }))
    : [...new Set(catalog.models.flatMap(m => m.efforts))].map(e => ({ command: '/effort ' + e, hint: 'Set effort' }))
  return rows.filter(o => (o.command + ' ' + o.hint).toLowerCase().includes(value.toLowerCase()))
}

type Rule = [names: string, confirm: Consent, args?: RegExp]
const fresh: Consent = {
  title: 'Leave this conversation?', action: 'Send command',
  detail: 'The CLI starts or opens another conversation in this pane. The current context is gone from it.',
}
const access: Consent = {
  title: 'Change permissions?', action: 'Send command',
  detail: 'This command can let the agent do more without asking you.',
}
const clearGoal: Consent = {
  title: 'Clear goal?', detail: 'Remove the active goal from this conversation.', action: 'Clear goal',
}
// Matched by name and known alias on both ends, for either CLI. A command
// outside this list is sent as typed. That is not a statement that it is safe.
const rules: Rule[] = [
  ['clear reset new resume continue rewind undo checkpoint teleport', fresh],
  ['delete archive', {
    title: 'Remove this session?', action: 'Send command', detail: 'The CLI archives or permanently deletes this session.',
  }],
  ['exit quit', {
    title: 'Exit the CLI?', action: 'Exit', detail: 'The agent stops. Restart it on your PC to continue.',
  }],
  ['logout login signout', {
    title: 'Change sign-in?', action: 'Send command',
    detail: 'The CLI signs out or starts a new sign-in for this account. You may have to finish on your PC.',
  }],
  ['permissions allowed-tools approvals approve sandbox sandbox-add-read-dir setup-default-sandbox add-dir ' +
    'auto-mode-setup update-config fewer-permission-prompts yolo remote-control rc', access],
  ['config settings', access, /permission|sandbox|bypass|approv|auto ?mode|defaultmode|dangerous|trust|allow|acceptedits|dontask/i],
  ['goal', clearGoal, /^clear$/i],
]
const codexRules: Rule[] = [
  // Codex can alias bare /goal to /persistent when that feature is available.
  ['goal', {
    title: 'Send /goal?', action: 'Send /goal',
    detail: 'Depending on the Codex version, this opens goal status or changes persistent mode.',
  }, /^$/],
  ['persistent persistence', {
    title: 'Change persistent mode?', action: 'Change mode',
    detail: 'Send /persistent to Codex. The agent may continue working across turns.',
  }],
]

function consent(agent: string, name: string, args: string) {
  // Plugins can prefix a built-in name. Judge the last part as well.
  const names = [name.toLowerCase(), name.toLowerCase().split(':').pop()!]
  return [...(agent === 'codex' ? codexRules : []), ...rules].find(([list, , pattern]) =>
    names.some(n => list.split(' ').includes(n)) && (!pattern || pattern.test(args)))?.[1]
}

/** The wire grammar: one line, one command name, optional arguments. Any
 * name passes. The PC and the phone derive the same consent from it. */
export function parseSlash(agent: string, text: unknown): SlashCommand | undefined {
  if (!supported(agent) || typeof text !== 'string' || text.length > 1000 ||
      text !== text.trim() || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text)) return
  const match = /^\/([\p{L}\p{N}_][\p{L}\p{N}_:.-]{0,99})(?: +(\S.*))?$/u.exec(text)
  // An untouched placeholder is not an objective.
  if (!match || match[2]?.startsWith('<objective>')) return
  const confirm = consent(agent, match[1], match[2] ?? '')
  return confirm ? { text, confirm } : { text }
}
