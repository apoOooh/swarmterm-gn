import type { Pane, PaneCommand } from '../../src/remote/protocol'
import { acceptsMessages, sendOffer, type Waiting } from './drafts'
import { ChoiceBlock } from './live-screen'
import { QuestionCard } from './question-card'

type WaitingProps = {
  waiting: Waiting[]
  cancel: (item: Waiting) => void
}
type Props = WaitingProps & {
  pane: Pane
  live: boolean
  busy: boolean
  questionBusy: boolean
  act: (command: PaneCommand, trigger: HTMLButtonElement) => void
  press: (input: { key: 'up' | 'down' | 'enter' | 'escape' }, trigger: HTMLButtonElement) => void
  /** Send without proof of the message field. Undefined with nothing to send. */
  sendAnyway?: (trigger: HTMLButtonElement) => void
  openLive: () => void
}

const modes = {
  message: 'Send a message',
  answer: 'Send a text answer',
  wait: 'Messages wait until this is answered',
}

function mode({ agent, status, phase, input, question, menu, anyway, draft: paneDraft }: Pane) {
  if (anyway?.own) return 'Your message may be in the message field. The PC cannot read it.'
  if (menu?.held === 'request') return 'Review the request in Live output.'
  if (agent === 'claude-code' && menu?.held && !question && input !== 'answer')
    return 'Use … → Answer for prompts and login codes. Keep codes out of chat.'
  if (menu?.held === 'other') return 'The PC cannot read the message field.'
  if (menu?.held && !question && input !== 'answer') return 'A menu or question is open in this pane.'
  if (status === 'blocked') return input ? modes[input] : 'Check input on the PC'
  if (anyway?.refused && paneDraft) return 'Check the PC draft before sending again.'
  if (anyway?.refused) return 'Check the conversation before retrying.'
  if (anyway) return 'The PC cannot read the message field.'
  if (phase === 'starting') return 'The agent is starting. You can write, but not send yet.'
  if (phase === 'exited') return 'The agent has exited. Start a new session to go on.'
  return 'No agent status yet. Check Live output.'
}

export function WaitingList({ waiting, cancel }: WaitingProps) {
  if (!waiting.length) return null
  return (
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
  )
}

/** Unsent text on the PC blocks every message. Nobody has to walk there. */
function Leftover({ pane, busy, act }: Pick<Props, 'pane' | 'busy' | 'act'>) {
  const { draft } = pane
  if (!draft) return null
  const finish = (op: 'draft.send' | 'draft.clear') => (e: React.MouseEvent<HTMLButtonElement>) =>
    act({ op, draft: draft.id }, e.currentTarget)
  const popup = draft.own ? undefined : 'dialog'
  return (
    <div className="question-actions leftover" role="region" aria-label="Unsent text on the PC">
      <small>{draft.own ? 'Your last message is still unsent on the PC.'
        : draft.list ? 'A list, or unsent numbered text on the PC.' : 'Unsent text in the message field on the PC.'}</small>
      {!draft.list && <button disabled={busy} aria-haspopup={popup} onClick={finish('draft.send')}>Send PC draft</button>}
      <button disabled={busy} aria-haspopup={popup} onClick={finish('draft.clear')}>Clear PC draft</button>
    </div>
  )
}

export function InputContext({ pane, live, busy, questionBusy, act, press, sendAnyway, openLive, waiting, cancel }: Props) {
  const { question, menu, status, cliQueue } = pane
  const anyway = sendOffer(pane)
  const held = menu?.held
  if (menu?.review) return (
    <div className="input-context">
      <div className="question-actions">
        <small id="input-mode">Page down to return to the pending answer.</small>
        {!live && <button onClick={openLive}>Show screen</button>}
      </div>
    </div>
  )
  const form = !live && pane.phase !== 'exited' && pane.questionForm
  const asks = form || status === 'blocked' || held || anyway || !acceptsMessages(pane)
  if (!cliQueue && !asks && !waiting.length && !pane.draft) return null
  return (
    <div className="input-context">
      <WaitingList waiting={waiting} cancel={cancel} />
      {cliQueue && (
        <div className="question-actions" role="region" aria-label="CLI queue">
          <small aria-live="polite">{cliQueue.count ? cliQueue.count + ' queued in the CLI' : 'Queued in the CLI'}</small>
          {!live && <button onClick={openLive}>Show screen</button>}
          {cliQueue.steer && (
            <button disabled={busy} aria-haspopup="dialog"
              onClick={e => act({ op: 'queue.steer', queue: cliQueue.id }, e.currentTarget)}>Send queued</button>
          )}
        </div>
      )}
      <Leftover pane={pane} busy={busy} act={act} />
      {form ? (
        <QuestionCard key={form.token} form={form} agent={pane.agent} disabled={busy || questionBusy}
          act={act} openLive={openLive} />
      ) : asks && (
        <div className="question">
          {question && <ChoiceBlock label="Current question" text={question} />}
          <div className="question-actions">
            <small id="input-mode" aria-live="polite">{mode(pane)}</small>
            {question && (
              <button disabled={busy || !pane.action} aria-haspopup="dialog"
                onClick={(e) => act({ op: 'agent.answer', text: question }, e.currentTarget)}>
                Confirm highlighted answer
              </button>
            )}
            {(held || anyway) && !live && <button onClick={openLive}>Show screen</button>}
            {held && live && (
              <>
                <button disabled={busy} onClick={e => press({ key: 'up' }, e.currentTarget)}>Up</button>
                <button disabled={busy} onClick={e => press({ key: 'down' }, e.currentTarget)}>Down</button>
                <button disabled={busy} aria-haspopup="dialog" onClick={e => press({ key: 'enter' }, e.currentTarget)}>Enter</button>
              </>
            )}
            {held && (
              <button disabled={busy} aria-haspopup="dialog" onClick={e => press({ key: 'escape' }, e.currentTarget)}>
                {held === 'request' ? 'Decline' : 'Close with Esc'}
              </button>
            )}
            {anyway && (
              <button disabled={busy || (!anyway.own && !sendAnyway)} aria-haspopup="dialog"
                onClick={e => anyway.own ? act({ op: 'draft.send', anyway: anyway.id }, e.currentTarget)
                  : sendAnyway?.(e.currentTarget)}>
                {anyway.own ? 'Press Enter anyway' : 'Send anyway'}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
