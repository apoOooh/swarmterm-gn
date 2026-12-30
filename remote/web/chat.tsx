import { ReplyContext, ReplyPreview } from './reply'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUp, ChevronDown, Eye, Slash, Square } from 'lucide-react'
import { MAX_PROMPT_LENGTH, supported, type Pane, type PaneCommand, type Response } from '../../src/remote/protocol'
import { argumentOptions, parseSlash, slashOptions } from '../../src/remote/slash'
import { agentName } from './agent'
import { acceptsMessages, answering } from './drafts'
import type { useComposer } from './use-composer'
import { allowsFiles, canStageFiles } from './composer-files'
import { AttachedFiles, useFilePicker } from './file-picker'
import { InputContext, WaitingList } from './input-context'
import { MenuControls, type Commands, type MenuInput } from './cli'
import { LiveOutput, type Reading } from './live-output'
import { Thread, type useHistory } from './thread'

type ChatProps = {
  online: boolean
  bookmark: { current?: Reading }
  pane: Pane
  saved: boolean
  readLive: boolean
  setMode: (live: boolean) => void
  history: ReturnType<typeof useHistory>
  output: string
  boundary?: number
  earlierOutput: (offset: number) => Promise<Response>
  newSession: (button: HTMLButtonElement) => void
  contentError: string
  composer: ReturnType<typeof useComposer>['composer']
  busy: boolean
  act: (command: PaneCommand, trigger: HTMLButtonElement) => void
  commands: Commands
  press: (input: MenuInput, trigger: HTMLButtonElement, done?: () => void) => void
  pressing: boolean
  questionBusy: boolean
}

export function Chat({
  online, pane: p, saved, readLive, setMode, history, output, boundary, earlierOutput, newSession, contentError, composer, busy, act,
  commands, press, pressing, bookmark, questionBusy,
}: ChatProps) {
  // Keys only fit a menu the CLI opened itself. InputContext covers the rest.
  const [reading, setReading] = useState(false)
  const reviewing = readLive && reading
  const menu = p.menu?.held || p.anyway || (!readLive && p.questionForm) ? undefined : p.menu
  const canSendAnyway = composer.files?.length ? allowsFiles(p)
    : composer.draft.trim() ? !composer.draft.trimStart().startsWith('/') : composer.waiting.length > 0
  return (
    <>
      {readLive && !saved && !contentError ? (
        <LiveOutput bookmark={bookmark} setReading={setReading} boundary={boundary} output={output} menu={!!p.menu}
          read={earlierOutput} pages={p.menu?.pages} disabled={busy || pressing} press={press} />
      ) : (
        <ReplyContext.Provider value={!saved && supported(p.agent) && !menu && !p.question && p.input !== 'answer' &&
          p.phase !== 'exited' && !composer.sending && !composer.draft.trimStart().startsWith('/') ? composer.reply : undefined}>
        <Thread working={online && !saved && !readLive && !contentError && !p.menu && !p.anyway &&
          p.status === 'working' && p.phase !== 'exited'} agent={p.agent} history={history} receipts={composer.receipts}>
          {contentError && !history.stale ? (
            <p role="alert">{contentError}</p>
          ) : saved && !p.history ? (
            <p>Restore this workspace to view its live panes.</p>
          ) : !p.history && !readLive ? (
            <p>Chat history is not available yet. You can send a message here or check Live output.</p>
          ) : null}
        </Thread>
        {p.historyPreview && <div className="notice-text" role="status">Last saved conversation. Waiting for the CLI to confirm the current session.</div>}
        </ReplyContext.Provider>
      )}
      {saved && p.history && (
        <nav className="preview-controls" aria-label="Preview controls">
          <small><Eye size={16} aria-hidden="true" />Read only</small>
          <button className="primary" disabled={busy} aria-haspopup="dialog"
            onClick={e => act({ op: 'session.resume' }, e.currentTarget)}>Resume on PC</button>
        </nav>
      )}
      {!saved && p.phase === 'exited' && (
        <button disabled={busy} onClick={e => newSession(e.currentTarget)}>Start a new session</button>
      )}
      {!saved && supported(p.agent) && (menu ? (
        <>
          {composer.waiting.length > 0 && (
            <div className="input-context"><WaitingList waiting={composer.waiting} cancel={composer.cancel} /></div>
          )}
          <MenuControls key={menu.id} menu={menu} live={readLive} open={() => setMode(true)}
            draft={!!composer.draft || !!composer.files?.length} busy={busy || reviewing} pending={pressing} press={press} />
        </>
      ) : (
        <>
          <AttachedFiles composer={composer} enabled={allowsFiles(p) && !composer.draft.trimStart().startsWith('/')} />
          <InputContext pane={p} live={readLive} busy={busy || pressing || reviewing} act={act} waiting={composer.waiting} cancel={composer.cancel}
            questionBusy={!online || questionBusy}
            sendAnyway={canSendAnyway ? composer.sendAnyway : undefined}
            press={press} openLive={() => setMode(true)} />
          {composer.quote && <ReplyPreview prefix={composer.quote} cancel={() => composer.reply()} />}
          <Composer pane={p} composer={composer} busy={busy} act={act} commands={commands} />
        </>
      ))}
    </>
  )
}

type ComposerProps = Pick<ChatProps, 'pane' | 'composer' | 'busy' | 'act' | 'commands'>

function Composer({ pane, composer, busy, act, commands }: ComposerProps) {
  const { draft, sending, edit, send, files } = composer
  const slash = !composer.quote && draft.trimStart().startsWith('/')
  const enabled = allowsFiles(pane) && !slash
  const footer = useRef<HTMLElement>(null)
  const pointerDown = useRef(false)
  const [expanded, expand] = useState(false)
  const picker = useFilePicker(composer, canStageFiles(pane) && !slash, expanded)
  function collapse(keyboard: boolean) {
    // Touch explicitly dismisses the software keyboard. A keyboard user
    // needs a stable target when a command or Collapse itself disappears.
    if (keyboard) {
      if (picker.menu) footer.current?.querySelector<HTMLButtonElement>('.paperclip')?.focus()
      else if (!document.activeElement?.closest('.composer-tools')) picker.editor.current?.focus({ preventScroll: true })
    } else picker.editor.current?.blur()
    picker.dismiss()
    expand(false)
  }
  useEffect(() => {
    if (!expanded && !picker.menu) return
    // Wait for the click target to be established. Shrinking on pointer
    // blur would move Latest or a transcript link out from under the tap.
    function outside(e: MouseEvent) {
      if (e.target instanceof Node && !footer.current?.contains(e.target)) {
        picker.dismiss()
        expand(false)
      }
    }
    function track(e: MouseEvent) {
      pointerDown.current = e.type === 'mousedown'
    }
    document.addEventListener('mousedown', track, true)
    document.addEventListener('mouseup', track, true)
    document.addEventListener('click', outside, true)
    return () => {
      pointerDown.current = false
      document.removeEventListener('mousedown', track, true)
      document.removeEventListener('mouseup', track, true)
      document.removeEventListener('click', outside, true)
    }
  }, [expanded, picker.menu])
  const pending = useRef(sending)
  useLayoutEffect(() => {
    // Collapse on submission and reopen a recovered draft only on failure.
    if (sending && !pending.current) expand(false)
    if (pending.current && !sending) expand(!!draft)
    pending.current = sending
  }, [sending, draft])
  // Keep the same editor, selection and IME through every live input state.
  const { agent, status } = pane
  const last = composer.receipts.at(-1)
  const retry = last?.status === 'Delivery unknown' && last.text === (composer.quote ?? '') + draft &&
    last.files.length === (files?.length ?? 0) && last.files.every((name, i) => files?.[i].name === name)
  const working = status === 'working'
  const interruptible = working || (agent === 'codex' && status === 'blocked' &&
    pane.input === 'message' && !!pane.action && !pane.question && !pane.menu)
  const ready = acceptsMessages(pane)
  const available = !!pane.slash && !!pane.generation && (status === 'idle' || working)
  const command = slash && available && parseSlash(agent, draft)
  const deferCompact = working && agent === 'codex' && draft === '/compact' && !!command
  const hold = answering(pane)
  const placeholder = (working ? 'Steer' : 'Message') + (expanded ? ' ' + agentName(agent) : '')
  const queue = !files?.length && !slash && status === 'blocked' && pane.input === 'wait'
  const listing = expanded && slash && supported(agent)
  const { catalog, loading, load } = commands
  useEffect(() => {
    if (listing) load()
  }, [listing, load])
  const options = listing
    ? [...argumentOptions(catalog, draft), ...slashOptions(agent, draft, catalog?.commands)] : []
  function help() {
    if (status !== 'idle' && !working) return 'Finish the open prompt before sending a command.'
    if (deferCompact) return 'Codex will compact the conversation after this task finishes.'
    if (!available) return 'Update the desktop for slash commands.'
    if (draft === '/goal ') return 'Type a one-line objective, then tap Send.'
    if (draft.length > 1 && !command) return 'Use one line: / and a command name, then any options.'
    if (command) {
      const name = draft.split(' ')[0]
      const known = options.find(o => o.command === draft) ??
        slashOptions(agent, '', catalog?.commands).find(o => o.command === name || o.aliases?.includes(name))
      if (!known) return 'Not in the list. It is sent to the CLI as typed.'
      return known.hint + ('args' in known && known.args ? ' · ' + known.args : '')
    }
    if (loading && !catalog) return 'Asking the CLI for its commands… You can type any command.'
    if (agent === 'codex') return 'Suggestions and your skills. Codex does not report its commands. You can type any other.'
    return catalog ? 'Type to search the CLI’s commands and your skills, or enter any other command.'
      : 'Suggestions. The CLI did not report its commands. You can type any other.'
  }
  function insert(text: string) {
    edit(text.replace('<objective>', '') + (text.startsWith('$') ? ' ' : ''))
    expand(true)
    footer.current?.querySelector('textarea')?.focus()
  }
  return (
    <footer
      className={expanded ? 'composer expanded' : 'composer'}
      ref={footer}
      onBlur={(e) => {
        if (!pointerDown.current && !e.currentTarget.contains(e.relatedTarget)) {
          picker.dismiss()
          expand(false)
        }
      }}
      onKeyDown={(e) => {
        if (!e.nativeEvent.isComposing && e.key === 'Escape') collapse(true)
      }}
      onMouseDown={(e) => {
        // Keep the keyboard and control positions stable through a tap.
        if (e.target instanceof Element && e.target.closest('button')) e.preventDefault()
      }}
    >
      <div className="composer-tools">
        {picker.trigger}
        {supported(agent) && !composer.quote && !draft && !files?.length && (
          <button className="slash-trigger" aria-label="Slash commands" title="Slash commands"
            disabled={sending} onClick={() => insert('/')}><Slash size={16} aria-hidden="true" /></button>
        )}
        {interruptible && (
          <button
            className="interrupt"
            disabled={busy || !pane.action}
            aria-label="Interrupt agent"
            title="Interrupt agent"
            aria-haspopup="dialog"
            onClick={(e) => act({ op: 'agent.interrupt' }, e.currentTarget)}
          >
            <Square size={17} fill="currentColor" aria-hidden="true" />
          </button>
        )}
      </div>
      {picker.popup}
      <div className="message-field">
        {expanded && <div className="message-size" aria-hidden="true">{draft + ' '}</div>}
        <textarea
          ref={picker.editor}
          onPaste={picker.paste}
          onKeyDown={picker.key}
          onSelect={e => picker.selection(e.currentTarget)}
          readOnly={sending}
          value={draft}
          onFocus={() => expand(true)}
          onClick={() => expand(true)}
          onChange={(e) => {
            expand(true)
            picker.selection(e.target, true)
            edit(e.target.value)
          }}
          maxLength={MAX_PROMPT_LENGTH}
          aria-label={'Message ' + agent}
          autoCapitalize={slash ? 'none' : undefined}
          autoCorrect={slash ? 'off' : undefined}
          aria-describedby={slash && expanded ? 'command-help' : status === 'blocked' || !ready ? 'input-mode' : undefined}
          placeholder={sending ? 'Sending…' : hold ? 'Draft' : placeholder}
        />
      </div>
      {expanded && slash && (
        <section className="slash-options" aria-label={agentName(agent) + ' commands'}>
          <p id="command-help" role="status">
            {help()}
          </p>
          {options.map(({ command, hint }) => (
            <button key={command} disabled={sending} onClick={() => insert(command)}>
              <code>{command}</code><span>{hint}</span>
            </button>
          ))}
        </section>
      )}
      {expanded && (
        <button
          className="collapse-editor"
          aria-label="Collapse editor"
          title="Collapse editor"
          onClick={e => collapse(e.detail === 0)}
        >
          <ChevronDown size={20} aria-hidden="true" />
        </button>
      )}
      <button
        className="primary"
        disabled={busy || !ready || picker.reading || (hold && (!pane.action || slash || !!files?.length)) ||
          (files?.length ? !enabled : !draft.trim() || (slash && !command))}
        aria-label={hold ? 'Wait for chat' : deferCompact || queue || retry ? undefined : 'Send'}
        aria-haspopup={command && command.confirm ? 'dialog' : undefined}
        onClick={e => send(e.currentTarget)}
      >
        {hold ? <span>Wait<span className="hold-suffix"> for chat</span></span>
          : deferCompact || queue ? 'Queue' : retry ? 'Retry' : <ArrowUp size={21} aria-hidden="true" />}
      </button>
    </footer>
  )
}
