import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { NAVIGATION, notSent, paneRequest, paneTarget, type Request, type Response, type Workspace } from '../../src/remote/protocol'
import { Client, pairing, pendingPair, storageAdvice, type Device } from './client'
import { MediaScope, useMediaSeen } from './media'
import { PaneAccounts } from './accounts'
import { Chat } from './chat'
import { useCommands, type MenuInput } from './cli'
import { RecoveredFile } from './file-picker'
import { CreateDialog } from './create-dialog'
import type { CreateIntent } from './create'
import { Directory, useDirectoryView } from './directory'
import { SessionHeader } from './session-header'
import { recentScope, useSessionConfirmation } from './session-confirmation'
import { PairingApproval } from './pairing-approval'
import { draftIdentity } from './drafts'
import { useComposer } from './use-composer'
import { RecentSessions } from './recent'
import { useHistory } from './thread'

const wide = window.matchMedia('(min-width: 960px)')
function onWidthChange(update: () => void) {
  wide.addEventListener('change', update)
  return () => wide.removeEventListener('change', update)
}

function findPane(rows: Workspace[], target?: string) {
  const w = rows.find((x) => x.panes.some((p) => x.id + '/' + p.id === target))
  return { w, p: w?.panes.find((x) => w.id + '/' + x.id === target) }
}

export function Session({ pc, leave }: { pc: string; leave: (message: string) => void }) {
  const ref = useRef<Client | null>(null)
  const refresh = useCallback(() => { void ref.current?.request({ op: 'account.refresh' }) }, [])
  const [ready, setReady] = useState(false)
  const [inventory, setInventory] = useState<Pick<Response, 'workspaces' | 'launch' | 'note'>>()
  const rows = inventory?.workspaces ?? []
  const received = useRef<Workspace[]>(undefined)
  const [recent, browse] = useState<Workspace | 'expired'>()
  const [target, pick] = useState<string>()
  const [controlsOpen, setControlsOpen] = useState(false)
  // The keyboard may already be open when editing starts, or shrink only
  // the visual viewport afterwards. Leave the arrow available in either case.
  const makeRoomForEditor = useCallback(() => {
    if (document.activeElement?.matches(
      '.short-viewport .composer textarea, .compact-viewport .input-context + .composer textarea',
    )) setControlsOpen(false)
  }, [])
  useEffect(() => {
    if (!controlsOpen) return
    const viewport = window.visualViewport ?? window
    viewport.addEventListener('resize', makeRoomForEditor)
    return () => viewport.removeEventListener('resize', makeRoomForEditor)
  }, [controlsOpen, makeRoomForEditor])
  const [live, setLive] = useState(false)
  const seen = useMediaSeen()
  const directoryView = useDirectoryView()
  const desktop = useSyncExternalStore(onWidthChange, () => wide.matches)
  const [connectionError, setConnectionError] = useState('')
  const [pairingCode, setPairingCode] = useState('')
  const [fallback, showFallback] = useState(false)
  const [notice, notify] = useState('')
  const [acting, lock] = useState(false)
  const [creating, choose] = useState<CreateIntent>()
  const [output, display] = useState('')
  const identity = useRef<string | undefined>(undefined)
  const { w, p } = findPane(rows, target)
  const [contentError, setContentError] = useState('')
  const endpoint = paneTarget(w?.id, p)
  // Async callbacks need the latest selection even before React re-renders.
  const current = useRef(target)
  const confirmation = useSessionConfirmation(rows, act)
  const commands = useCommands(ref, w, p)
  // A sent command can open a menu shortly after. Bring the user there once.
  // The menu can arrive before the acknowledgement of its command.
  const menuUntil = useRef(0)
  function expectMenu(pending: boolean, ok = false) {
    if (pending) menuUntil.current = Date.now() + 30000
    else if (!ok) menuUntil.current = 0
    else if (menuUntil.current) menuUntil.current = Date.now() + 10000
  }
  const [pressing, setPressing] = useState(0)
  const { messages, dispatch, sending, composer, update: updateDrafts } = useComposer({
    client: ref, workspace: w, pane: p, notify, expectMenu,
    confirmSlash: (command, trigger, send) => confirmation.act(command, trigger, undefined, send),
    selected: () => current.current === target && identity.current === p?.generation,
    paused: !ready || acting || !!creating || !!confirmation.dialog,
  })
  // Questions and queued messages can insert InputContext while the editor
  // stays focused. Match the compact layout before the next paint.
  useLayoutEffect(() => {
    makeRoomForEditor()
  }, [makeRoomForEditor, p?.status, composer.waiting.length])
  const busy = acting || sending
  const draft = messages.active.text
  const readLive = live || !p?.history
  const revision = useRef(0)
  const watching = useRef<'chat' | 'live' | undefined>(undefined)
  const suspended = useRef(false)
  const history = useHistory(async (read) => {
    if (!ref.current || !w || !p || current.current !== target ||
      identity.current !== p.generation || watching.current !== 'chat') return { id: '', error: 'Session changed.' }
    return ref.current.request(paneRequest(w.id, p, read))
  })
  function resetContent(resume = false) {
    confirmation.cancel()
    menuUntil.current = 0
    revision.current++
    suspended.current = resume && watching.current === 'chat' && !!current.current
    watching.current = undefined
    if (suspended.current) history.dispatch({ type: 'suspend' })
    else history.clear()
    display('')
    setContentError('')
  }
  useEffect(() => {
    let stopped = false
    let timer: number | undefined
    async function reconnect() {
      timer = undefined
      const r = await fetch('/api/devices', { cache: 'no-store' }).catch(() => undefined)
      const devices: Device[] | undefined = r?.ok ? await r.json().catch(() => undefined) : undefined
      if (stopped) return
      const device = Array.isArray(devices) && devices.find((d) => d.id === pc)
      if (device) {
        if (!device.online) resetContent()
        void start()
        return
      }
      if (r?.status === 401 || r?.status === 403 || r?.ok) resetContent()
      if (r?.status === 401 || r?.status === 403) notify('Session expired. Sign in again.')
      else if (devices) notify('Sign in with the account that owns this PC.')
      timer = window.setTimeout(reconnect, 5000)
    }
    function foreground() {
      if (document.visibilityState !== 'visible' || stopped) return
      if (timer !== undefined) {
        clearTimeout(timer)
        void reconnect()
      } else {
        void ref.current?.checkConnection(pc)
      }
    }
    async function start() {
      const key = await pairing(pc).catch(() => undefined)
      if (stopped) return
      if (!key || key.invite) resetContent()
      if (!key) {
        notify('')
        setPairingCode('')
        setConnectionError(storageAdvice)
        return
      }
      ref.current = new Client(
        pc,
        key,
        (r: Response) => {
          if (r.id === 'verify') {
            notify('')
            setPairingCode(r.note ?? '')
          }
          if (r.id === 'ready') {
            confirmation.update()
            showFallback(false)
            setPairingCode('')
            setConnectionError('')
            setReady(true)
            notify('')
          }
          if (r.workspaces) {
            const rows = received.current = r.workspaces
            confirmation.update(rows)
            browse((workspace) => {
              if (!workspace || workspace === 'expired') return workspace
              const updated = rows.find((x) => x.id === workspace.id)
              return updated && recentScope(updated) === recentScope(workspace) ? workspace : 'expired'
            })
            updateDrafts(rows)
            const { p } = findPane(rows, current.current)
            // Until this first authenticated inventory confirms the same
            // pane and generation, the offline view has no rendered chat.
            const needsChat = suspended.current || watching.current === 'chat'
            suspended.current = false
            if (current.current && (!p || p.generation !== identity.current || (needsChat && !p.history))) {
              resetContent()
              choose(undefined)
              notify('Session changed. Check the conversation before sending.')
              if (!p) {
                current.current = undefined
                pick(undefined)
              }
            }
            identity.current = p?.generation
            setInventory({ workspaces: rows, launch: r.launch, note: r.note })
          }
          if (r.target && r.target === current.current && r.generation === identity.current && watching.current) {
            const chat = watching.current === 'chat'
            if (chat ? r.output !== undefined || r.event === 'pane.output.changed'
              : r.page || r.event === 'thread.updated') return
            setContentError(r.error ?? '')
            if (chat) history.dispatch({ type: 'watch', page: r.error ? undefined : r.page })
            if (r.output !== undefined) display(r.output)
          }
        },
        (message, recovery) => {
          if (stopped) return
          updateDrafts()
          confirmation.update()
          resetContent(recovery === 'resume')
          browse((workspace) => workspace ? 'expired' : undefined)
          setPairingCode('')
          setReady(false)
          choose(undefined)
          received.current = undefined
          setInventory(undefined)
          if (recovery === 'stop') {
            notify('')
            setConnectionError(message)
            return
          }
          notify(message)
          if (pendingPair(pc)) return
          timer = window.setTimeout(reconnect, 5000)
        },
      )
    }
    document.addEventListener('visibilitychange', foreground)
    void start()
    return () => {
      document.removeEventListener('visibilitychange', foreground)
      stopped = true
      clearTimeout(timer)
      ref.current?.close()
    }
  }, [pc])
  useEffect(() => {
    if (!ready) return
    const requestedView = revision.current
    watching.current = readLive ? 'live' : 'chat'
    void ref.current
      ?.request({ op: 'watch', ...endpoint, text: watching.current })
      .then((r) => {
        if (r.error && requestedView === revision.current) notify(r.error)
      })
  }, [ready, target, readLive, w?.id, p?.id, p?.generation])
  function navigate(value?: string, output = false) {
    if (value === target && (live === output || !p?.history)) return
    const generation = findPane(rows, value).p?.generation
    if (value !== target) {
      setControlsOpen(false)
      dispatch({ type: 'navigate', destination: value && draftIdentity(value, generation) })
    }
    browse(undefined)
    choose(undefined)
    resetContent()
    notify('')
    setLive(output)
    current.current = value
    identity.current = generation
    pick(value)
  }
  const menuId = p?.menu?.id
  useEffect(() => {
    if (!menuId || Date.now() > menuUntil.current) return
    menuUntil.current = 0
    navigate(target, true)
  }, [menuId])
  function press(input: MenuInput, trigger: HTMLButtonElement, done?: () => void) {
    if (!w || !p?.menu) return
    const { id: menu, view, confirm, held } = p.menu
    const command = paneRequest(w.id, p, { op: 'menu.key', agent: p.agent, menu, view, ...input })
    const moves = 'key' in input && NAVIGATION.includes(input.key)
    if (confirm && (!moves || held)) confirmation.act(command, trigger, undefined, () => void sendKey({ ...command, confirmed: true }, done))
    else void sendKey(command, done)
  }
  async function sendKey(command: Omit<Request, 'id'>, done?: () => void) {
    // The desktop closes a connection that queues too many requests.
    if (!ready || !ref.current || busy || pressing >= 4 || current.current !== target ||
      identity.current !== command.generation) return
    setPressing(n => n + 1)
    const r = await ref.current.request(command)
    setPressing(n => n - 1)
    if (current.current !== target || identity.current !== command.generation) return
    notify(r.error ?? '')
    if (r.error) return
    done?.()
    if (r.output !== undefined && watching.current === 'live') display(r.output)
    // Show the redrawn menu now instead of at the next inventory. Consent
    // is checked against the same rows.
    const updated = received.current?.map(row => row.id !== command.workspaceId ? row : {
      ...row, panes: row.panes.map(pane => pane.id === command.paneId ? { ...pane, menu: r.menu } : pane),
    })
    if (!updated) return
    received.current = updated
    confirmation.update(updated)
    setInventory(old => old && { ...old, workspaces: updated })
  }
  async function act(request: Omit<Request, 'id'>) {
    const { op } = request
    if (!ready || !inventory || !ref.current || busy || current.current !== target ||
      identity.current !== endpoint.generation) return
    confirmation.cancel()
    lock(true)
    notify('')
    if (op === 'slash.send') expectMenu(true)
    const own = !!p?.draft?.own && p.draft.id === request.draft
    const r = await ref.current.request(request)
    lock(false)
    // Other text than the phone's says nothing about the copy kept here.
    if ((op === 'draft.send' || op === 'draft.clear') && target && !(r.error && (op === 'draft.clear' || notSent(r.error)))) dispatch({
      type: 'leftover', origin: draftIdentity(target, endpoint.generation),
      result: op === 'draft.clear' || !own ? 'kept' : r.error ? 'unknown' : 'sent',
    })
    if (current.current !== target || identity.current !== endpoint.generation) return
    if (op === 'slash.send') expectMenu(false, !r.error)
    if (r.error) {
      notify(r.error)
      return
    }
    if (r.note) notify(r.note)
    if (['session.resume', 'workspace.restore', 'pane.close'].includes(op)) navigate()
  }
  function create(intent: CreateIntent) {
    if (!ready || !inventory || busy || creating) return
    confirmation.cancel()
    if (inventory.launch?.some(row => row.agent === 'codex' && row.usageAvailable)) refresh()
    choose({ ...intent, workspaceId: intent.workspaceId ?? (w?.saved ? undefined : w?.id) })
  }
  if (recent && recent !== 'expired' && ready && ref.current) {
    return (
      <>
        <RecentSessions
          client={ref.current}
          workspace={recent}
          confirmResume={confirmation.resume}
          close={(message) => {
            confirmation.cancel()
            browse(undefined)
            notify(message ?? '')
          }}
        />
        {confirmation.dialog}
      </>
    )
  }
  function leavePC(trigger: HTMLButtonElement) {
    if (!draft && !messages.active.files?.length && !messages.previous.length && !messages.waiting.length) return leave('')
    confirmation.ask({
      trigger, title: 'Discard messages and leave?', target: 'PC · ' + pc.slice(0, 8),
      detail: 'Leaving will delete all drafts and previous messages kept in this tab.',
      action: 'Discard and leave', accept: () => leave(''),
    })
  }
  function cancelPairing() {
    // Home clears this tab's invitation and disables automatic reconnect.
    leave('Pairing cancelled. Connect with a saved key or scan a new code.')
  }
  const recovered = messages.previous.filter((d) => !d.origin)
  const directory = (
    <Directory
      view={directoryView}
      unread={seen.unread}
      current={target}
      rows={rows}
      note={inventory?.note}
      previous={messages.previous}
      expired={recent === 'expired'}
      busy={busy || !inventory}
      navigate={navigate}
      create={create}
      act={confirmation.act}
      browse={(workspace) => {
        confirmation.cancel()
        choose(undefined)
        notify('')
        browse(workspace)
      }}
    />
  )
  const inChat = ready && w && p && target
  const showRail = desktop && inChat
  return (
    <section className={'remote-connection' + (showRail ? ' split-view' : '')}>
      {confirmation.dialog}
      {showRail && directory}
      <div className="chat-panel" onFocus={makeRoomForEditor}>
        {inChat && (
          <button
            className="session-toggle"
            aria-expanded={controlsOpen}
            aria-label={controlsOpen ? 'Hide session controls' : 'Show session controls'}
            onClick={() => setControlsOpen(open => !open)}
          >
            {controlsOpen ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
          </button>
        )}
        <SessionHeader
          pc={pc}
          connection={connectionError ? 'Offline' : ready ? 'Online' : 'Connecting'}
          workspace={w?.name}
          pane={p}
          busy={busy}
          create={create}
          back={target ? () => navigate() : undefined}
          leave={leavePC}
          commands={commands}
          sendCommand={text => {
            if (w && p?.slash) void act(paneRequest(w.id, p, { op: 'slash.send', text, agent: p.agent, slash: p.slash }))
          }}
        />
        {creating && ready && ref.current && (
          <CreateDialog
            intent={creating}
            client={ref.current}
            rows={rows}
            launch={inventory?.launch}
            partial={!!inventory?.note}
            current={target}
            close={(message, reveal) => {
              choose(undefined)
              if (reveal) {
                directoryView.reveal(reveal)
                navigate()
              }
              if (message) notify(message)
            }}
            open={({ workspaceId, paneId }) => {
              directoryView.reveal(workspaceId)
              navigate(workspaceId + '/' + paneId)
            }}
          />
        )}
        {(notice || messages.active.status === 'unknown') && (
          <div className="session-notices">
            <div className="notice-text">
              {notice && <div role="status">{notice}</div>}
              {messages.active.status === 'unknown' && (
                <div role="alert">Send unconfirmed. Check the conversation before retrying.</div>
              )}
            </div>
            {notice && <button aria-label="Dismiss notice" onClick={() => notify('')}>×</button>}
          </div>
        )}
        {recovered.length > 0 && (
          <div className="previous">
            {recovered.map((m, i) => (
              <details key={recovered.length - i}>
                <summary>
                  {m.status === 'draft' ? 'Previous draft' :
                    m.status === 'unsent' ? 'Not sent · Previous message' :
                    m.status === 'sent' ? 'Sent to previous session' : 'Delivery unconfirmed'}
                </summary>
                {m.files?.map((file, i) => <RecoveredFile key={i} file={file} />)}
                <textarea aria-label="Previous message" readOnly value={m.text} onFocus={(e) => e.target.select()} />
                <button
                  disabled={busy}
                  aria-haspopup="dialog"
                  onClick={(e) => confirmation.ask({
                    trigger: e.currentTarget, title: 'Discard previous message?',
                    target: 'Message ' + (i + 1) + ' of ' + recovered.length + ' · PC ' + pc.slice(0, 8),
                    detail: 'Delete this copy from the tab. You won’t be able to recover it here.',
                    action: 'Discard', accept: () => dispatch({ type: 'discard', draft: m }),
                  })}
                >
                  Discard previous message
                </button>
              </details>
            ))}
          </div>
        )}
        {!ready && !connectionError && pairingCode ? (
          <PairingApproval code={pairingCode} cancel={cancelPairing} />
        ) : !ready || (target && !p) ? (
          <article>
            {connectionError ? (
              <p role="alert">{connectionError}</p>
            ) : (
              <h2>Connecting to PC · {pc.slice(0, 8)}</h2>
            )}
            {!connectionError && pendingPair(pc) && (
              <>
                <p>If the code does not appear, cancel and scan a fresh QR code.</p>
                <button onClick={cancelPairing}>Cancel pairing</button>
              </>
            )}
            {(draft || messages.active.files?.length) ? (
              <>
                <p>{connectionError
                  ? 'Copy your draft before pairing again.'
                  : 'Keep this tab open to retain your draft. Return here after signing in.'}</p>
                {messages.active.files?.map((file, i) => <RecoveredFile key={i} file={file} />)}
                <textarea aria-label="Unsent draft" readOnly value={draft} onFocus={(e) => e.target.select()} />
              </>
            ) : null}
            {connectionError ? (
              <button onClick={(e) => leavePC(e.currentTarget)}>Back to PCs</button>
            ) : (
              <button
                onClick={() => {
                  // noopener can return null even when the new tab opens.
                  showFallback(true)
                  try {
                    window.open('/#reauth', '_blank', 'noopener')
                  } catch {
                    notify('Sign-in tab blocked. Use the link below.')
                  }
                }}
              >
                Sign in again
              </button>
            )}
            {!connectionError && fallback && (
              <p>
                If the sign-in tab was blocked, allow pop-ups or use this link.{' '}
                <a href="/#reauth" target="_blank" rel="noopener">Open sign-in in a new tab</a>
              </p>
            )}
          </article>
        ) : !target || !w || !p ? (
          directory
        ) : (
          <MediaScope key={draftIdentity(target, p.generation)} client={ref.current!}
            workspace={w.id} pane={p} seen={seen}>
            <Chat
              accounts={!w.saved && p.account && (
                <PaneAccounts key={p.account.revision} pane={p} busy={busy} refresh={refresh}
                  options={inventory?.launch?.find(row => row.agent === p.agent)}
                  choose={(choice, cancel, trigger) => confirmation.act(paneRequest(w.id, p, {
                    op: cancel ? 'account.cancel' : 'account.switch', agent: p.agent,
                    account: choice.id, accountRevision: p.account!.revision,
                  }), trigger, choice.name)} />
              )}
              pane={p}
              saved={w.saved}
              readLive={readLive}
              setMode={(mode) => navigate(target, mode)}
              history={history}
              output={output}
              contentError={contentError}
              composer={composer}
              busy={busy}
              commands={commands}
              press={press}
              pressing={pressing > 0}
              act={(command, trigger) => confirmation.act(paneRequest(w.id, p, command), trigger)}
            />
          </MediaScope>
        )}
      </div>
    </section>
  )
}
