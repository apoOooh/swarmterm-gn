import { useId, useLayoutEffect, useRef, useState } from 'react'
import type { PaneCommand, QuestionForm } from '../../src/remote/protocol'
import { answerErrors, answerTextIssue } from '../../src/remote/answer-text'
import { agentName } from './agent'
import './question-card.css'

type Props = {
  form: QuestionForm
  agent: string
  disabled: boolean
  act: (command: PaneCommand, trigger: HTMLButtonElement) => void
  openLive: () => void
}

/** Remount on each new desktop token. An unrelated inventory refresh keeps
 * the local choices, while a changed prompt never inherits the previous tap. */
export function QuestionCard({ form, agent, disabled, act, openLive }: Props) {
  const { mode, options, question, page, total, token: formToken } = form
  const multiple = mode === 'multiple'
  const review = mode === 'review'
  const opener = mode === 'opener'
  const group = useId()
  const scroll = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const panel = scroll.current
    if (!panel) return
    // A keyboard or orientation change can move the footer over a field
    // after the browser has already scrolled it into view for Tab.
    const observer = new ResizeObserver(() => {
      panel.querySelector<HTMLElement>('input:focus-visible')?.scrollIntoView({ block: 'nearest' })
    })
    observer.observe(panel)
    return () => observer.disconnect()
  }, [])
  const [picked, setPicked] = useState(() => multiple ? options.filter(o => o.checked).map(o => o.id) : [])
  const [edited, setEdited] = useState(false)
  const [other, setOther] = useState(false)
  // Notes belong to just one option. A temporary change of radio selection
  // must neither discard the note nor attach it to a different answer.
  const [entries, setEntries] = useState(() => new Map<string | undefined, string>())
  const text = entries.get(picked[0]) ?? ''
  const needsText = other || mode === 'text'
  const showText = needsText || (form.notes && !!picked.length)
  const issue = showText && text.trim() ? answerTextIssue(text.trim(), form.answerArea) : undefined
  const ready = !issue && (review || opener || (needsText ? !!text.trim() : edited && !!picked.length))
  const all = review || form.all

  function choose(id: string) {
    setEdited(true)
    setOther(false)
    setPicked(old => !multiple ? [id] : old.includes(id) ? old.filter(x => x !== id) : [...old, id])
  }

  function submit(trigger: HTMLButtonElement) {
    if (disabled || !ready) return
    if (opener) return act({ op: 'question.open', agent, formToken }, trigger)
    const ids = options.filter(o => picked.includes(o.id)).map(o => o.id)
    act({ op: 'question.submit', agent, formToken, confirmed: true,
      answer: { ids, ...(showText && text.trim() ? { text: text.trim() } : {}) } }, trigger)
  }

  return (
    <div className="question-form">
      <div ref={scroll} className="question-scroll" tabIndex={0} role="region" aria-label="Current question"
        onFocus={event => {
          if (event.target.matches('input:focus-visible')) event.target.scrollIntoView({ block: 'nearest' })
        }}>
        <div className="question-progress" aria-live="polite" aria-atomic="true">
          <strong>{agentName(agent)}</strong>
          <span>{review ? 'Review answers' : page && total ? 'Question ' + page + ' of ' + total : 'Question'}</span>
        </div>
        <fieldset disabled={disabled}>
          <legend dir="auto">{question}</legend>
          <small id="input-mode">{opener ? 'You can keep chatting.' : review ? 'Check all answers before sending.'
            : multiple ? 'Choose one or more' : mode === 'single' ? 'Choose one' : 'Type your answer'}</small>
          {options.map(({ id, label, description }) => (
            <label key={id} className="question-option">
              {!review && <input type={multiple ? 'checkbox' : 'radio'} name={group}
                checked={picked.includes(id)} onChange={() => choose(id)} />}
              <span dir="auto">{label}{description && <small dir="auto">{description}</small>}</span>
            </label>
          ))}
          {form.other && mode === 'single' && <label className="question-option">
            <input type="radio" name={group} checked={other} onChange={() => {
              setPicked([])
              setOther(true)
            }} />Write another answer
          </label>}
          {showText && <input type="text" aria-label={needsText ? 'Your answer' : 'Optional notes'}
            placeholder={needsText ? 'Your answer' : 'Optional notes'} autoComplete="off" aria-invalid={!!issue} aria-describedby={issue ? group + '-issue' : undefined}
            dir="auto" value={text} onChange={e => setEntries(new Map(entries).set(picked[0], e.currentTarget.value))} />}
          {issue && <small id={group + '-issue'} role="alert">{answerErrors[issue]}</small>}
          {multiple && !edited && !!picked.length &&
            <button type="button" onClick={() => setEdited(true)}>Keep checked choices</button>}
          {all && !review && <small>This sends all your answers.</small>}
        </fieldset>
      </div>
      <div className="question-footer">
        <button type="button" onClick={openLive}>Show screen</button>
        <button type="button" className="primary" disabled={disabled || !ready} onClick={e => submit(e.currentTarget)}>
          {opener ? 'Open question' : all ? 'Send all' : 'Send answer'}
        </button>
      </div>
    </div>
  )
}
