import type { Pane } from '../../src/remote/protocol'
import type { Waiting } from './drafts'

type Props = {
  pane: Pane
  busy: boolean
  act: (command: { op: 'agent.answer'; text: string }, trigger: HTMLButtonElement) => void
  waiting: Waiting[]
  cancel: (item: Waiting) => void
}

const modes = {
  message: 'Send a message',
  answer: 'Send a text answer',
  wait: 'Messages wait for a choice on the PC',
}

export function InputContext({ pane, busy, act, waiting, cancel }: Props) {
  const { question, input, status } = pane
  if (status !== 'blocked' && !waiting.length) return null
  return (
    <div className="input-context">
      {waiting.length > 0 && (
        <div className="waiting-list" role="region" aria-label="Waiting messages" aria-live="polite">
          {waiting.map((item, index) => (
            <div className="waiting-message" key={item.key}>
              <div>
                <small>
                  {item.pending ? 'Sending…' : 'Waiting for chat'}
                  {waiting.length > 1 && ' · ' + (index + 1) + ' of ' + waiting.length}
                </small>
                <pre tabIndex={0}>{item.text}</pre>
              </div>
              <button disabled={!!item.pending} aria-label="Cancel waiting message"
                onClick={() => cancel(item)}>Cancel</button>
            </div>
          ))}
        </div>
      )}
      {status === 'blocked' && (
        <div className="question">
          {question && <pre tabIndex={0} aria-label="Current question">{question}</pre>}
          <div className="question-actions">
            <small id="input-mode" aria-live="polite">{input ? modes[input] : 'Check input on the PC'}</small>
            {question && (
              <button disabled={busy || !pane.action} aria-haspopup="dialog"
                onClick={(e) => act({ op: 'agent.answer', text: question }, e.currentTarget)}>
                Confirm highlighted answer
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
