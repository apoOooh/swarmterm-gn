import { createContext, useContext } from 'react'
import { Reply, X } from 'lucide-react'
import { sanitizePromptText } from '../../src/lib/prompt-sanitize'
import type { Message } from '../../src/remote/protocol'
import { agentName } from './agent'

export const ReplySource = createContext<string | undefined>(undefined)
export const ReplyContext = createContext<((quote: string) => void) | undefined>(undefined)

// Send plain text so queued prompts, transcripts and older desktops all retain the reference.
function quote(m: Message, agent: string) {
  const body = sanitizePromptText(m.text).trim().replace(/\r\n?|\u2028|\u2029/g, '\n')
  const marked = '> ' + body.replaceAll('\n', '\n> ')
  const excerpt = marked.length > 3000
  const lines = excerpt ? marked.slice(0, 2999).replace(/[\uD800-\uDBFF]$/, '') + '…' : marked
  const when = m.at ? ' · ' + m.at : ''
  return 'Replying to ' + agentName(agent) + when + (excerpt ? ' (excerpt)' : '') + ':\n' + lines + '\n\nMy reply:\n'
}

export function ReplyButton({ m, agent }: { m: Message; agent: string }) {
  const reply = useContext(ReplyContext)
  const source = useContext(ReplySource)
  const label = source ? 'Quote in main chat' : 'Reply to this message'
  if (!reply || !m.text.trim()) return null
  return <button type="button" className="reply-to" title={label} aria-label={label}
    onClick={e => {
      const field = e.currentTarget.closest('.chat-panel')?.querySelector<HTMLTextAreaElement>('footer.composer textarea')
      reply(quote(m, source ? 'subagent ' + sanitizePromptText(source).replace(/\s+/g,' ').slice(0,120) : agent))
      field?.focus({ preventScroll: true })
      field?.setSelectionRange(field.value.length, field.value.length)
    }}>{source && <span>Quote in main chat</span>}<Reply size={18} aria-hidden="true" /></button>
}

export function ReplyPreview({ prefix, cancel }: { prefix: string; cancel: () => void }) {
  const [title, ...lines] = prefix.split('\n').slice(0, -3)
  return <div className="reply-preview">
    <div><b>{title}</b><span>{lines.map(line => line.slice(2)).join(' ')}</span></div>
    <button aria-label="Cancel reply" onClick={e => {
      if (!e.detail) e.currentTarget.closest('.chat-panel')?.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus()
      cancel()
    }}><X size={18} aria-hidden="true" /></button>
  </div>
}
