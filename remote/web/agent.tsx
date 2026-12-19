import { Asterisk, CodeXml, Terminal } from 'lucide-react'

export function agentName(agent: string) {
  if (agent === 'claude-code') return 'Claude Code'
  if (agent === 'codex') return 'Codex'
  return agent && agent !== 'terminal' ? agent : 'Terminal'
}

export function AgentIcon({ agent }: { agent: string }) {
  const Icon = agent === 'codex' ? CodeXml : agent === 'claude-code' ? Asterisk : Terminal
  return (
    <span className="agent-icon" data-agent={agent} aria-hidden="true">
      <Icon size={agent === 'claude-code' ? 23 : 18} />
    </span>
  )
}
