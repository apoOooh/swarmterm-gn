import { AgentLinks, type AgentChoices } from './activity-rows'
import { Agents } from './agents'
import type { Reading } from './live-output'
import { pruneReadings, readingKey, trail, useTraversal, type Route } from './navigation'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { NAVIGATION, notSent, paneRequest, paneTarget, type Pane, type RemotePool, type Request, type Response, type Workspace } from '../../src/remote/protocol'
import {
  Client, keyProblem, KeyUnread, listDevices, noAnswer, pairing, pcOffline, pcReconnected, pendingPair, sessionExpired, type Recovery,
} from './client'
import { MediaScope, useMediaSeen } from './media'
import { PaneAccounts } from './accounts'
import { PoolDialog } from './pools'
import { Chat } from './chat'
import { useCommands, type MenuInput } from './cli'
import { RecoveredFile } from './file-picker'
import { CreateDialog } from './create-dialog'
import type { CreateIntent } from './create'
import { PaneDrawer } from './pane-drawer'
import { Directory, type DirectoryProps, useDirectoryView } from './directory'
import { SessionHeader } from './session-header'
import { recentScope, useSessionConfirmation } from './session-confirmation'
import { PairingApproval } from './pairing-approval'
import { draftIdentity } from './drafts'
import { useComposer } from './use-composer'
import { RecentSessions } from './recent'
import { useHistory } from './thread'
import { LiveScreen } from './live-screen'

const wide = window.matchMedia('(min-width: 960px)')
function onWidthChange(update: () => void) {
  wide.addEventListener('change', update)
  return () => wide.removeEventListener('change', update)
}

// Most drops are over at once. Slow down only while they are not.
const RETRY_MS = [500, 1000, 2000, 3000, 5000]
const STABLE_MS = 10000
// The PC drops a phone whose key it no longer accepts, and restarts its own
// connection each time. Ask rarely once that is the likely cause.
const REJECTED_MS = 15000
const REJECTIONS = 4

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
  const [recent, browse] = useState<(Workspace & { destination?: Pane }) | 'expired'>()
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
  const [problem, setProblem] = useState<'expired' | 'inUse'>()
  const [pcQuiet, setPcQuiet] = useState(false)
  const takeOver = useRef(() => {})
  const [pairingCode, setPairingCode] = useState('')
  const [fallback, showFallback] = useState(false)
  const [notice, notify] = useState('')
  const [acting, lock] = useState(false)
  const [creating, choose] = useState<CreateIntent>()
  const [poolEdit, editPool] = useState<{ trigger: HTMLButtonElement; pool?: RemotePool }>()
  const [output, display] = useState<{ output?: string; olderOutput?: number }>({})
  const identity = useRef<string | undefined>(undefined)
  const { w, p } = findPane(rows, target)
  const [contentError, setContentError] = useState('')
  const endpoint = paneTarget(w?.id, p)
  // Async callbacks need the latest selection even before React re-renders.
  const current = useRef(target)
  const confirmation = useSessionConfirmation(rows, act)
  const commands = useCommands(ref, w, p)
  // The screen a decision to send anyway is based on.
  function screen({ anyway, workspaceId, paneId, generation }: Omit<Request, 'id'>) {
    return anyway === undefined ? undefined : <LiveScreen read={async () => {
      if (!ref.current || identity.current !== generation) return { id: '' }
      return ref.current.request({ op: 'pane.read', workspaceId, paneId, generation })
    }} />
  }
  // A sent command can open a menu shortly after. Bring the user there once.
  // The menu can arrive before the acknowledgement of its command.
  const menuUntil = useRef(0)
  function expectMenu(pending: boolean, ok = false) {
    if (pending) menuUntil.current = Date.now() + 30000
    else if (!ok) menuUntil.current = 0
    else if (menuUntil.current) menuUntil.current = Date.now() + 10000
  }
  const [pressing, setPressing] = useState(0)
  const { messages, dispatch, sending, composer, finishSelection, update: updateDrafts, observe } = useComposer({
    client: ref, workspace: w, pane: p, notify, expectMenu,
    confirm: (command, trigger, send) => confirmation.act(command, trigger, undefined, send, screen(command)),
    selected: () => current.current === target && identity.current === p?.generation,
    paused: !ready || acting || !!creating || !!confirmation.dialog,
  })
  // Questions and queued messages can insert InputContext while the editor
  // stays focused. Match the compact layout before the next paint.
  useLayoutEffect(() => {
    makeRoomForEditor()
  }, [makeRoomForEditor, p?.status, p?.cliQueue?.id, composer.waiting.length])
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
  // A few reading positions can include earlier pages. Keep these in
  // this connection only, never URL, history.state or browser storage.
  const lastReading = useRef<{ key: string; bookmark: { current?: Reading } }>(undefined)
  const [bookmark, setBookmark] = useState<{ current?: Reading }>({})
  const chats = useRef(new Map<string, ReturnType<typeof history.snapshot>>())
  const pendingRoute = useRef(trail.current.target || trail.current.recent || trail.current.saved ? trail.current : undefined)
  const [agentTree, setAgentTree] = useState<AgentChoices>()
  const [restored, restoreView] = useState<Route>()
  function resetContent(resume = false) {
    confirmation.cancel()
    menuUntil.current = 0
    revision.current++
    // Several attempts can fail before the PC is back. Keep the first decision.
    suspended.current = resume && (suspended.current || watching.current === 'chat') && !!current.current
    watching.current = undefined
    if (suspended.current) history.dispatch({ type: 'suspend' })
    else history.clear()
    display({})
    setContentError('')
  }
  useEffect(() => {
    let stopped = false
    let timer: number | undefined
    let attempt: AbortController | undefined
    // Set while a retry waits for this tab to be visible again.
    let waiting = false
    let tries = 0
    let rejected = 0
    function retryLater() {
      attempt = undefined
      if (document.visibilityState !== 'visible') {
        waiting = true
        return
      }
      timer = window.setTimeout(reconnect, rejected >= REJECTIONS ? REJECTED_MS
        : RETRY_MS[Math.min(tries++, RETRY_MS.length - 1)])
    }
    async function reconnect() {
      clearTimeout(timer)
      timer = undefined
      waiting = false
      attempt?.abort()
      const mine = attempt = new AbortController()
      const { status, devices } = await listDevices(mine.signal)
      if (stopped || attempt !== mine) return
      const device = devices?.find((d) => d.id === pc)
      if (device?.online) {
        attempt = undefined
        void start()
        return
      }
      const signedOut = status === 401 || status === 403
      setProblem(signedOut ? 'expired' : undefined)
      if (signedOut) notify(sessionExpired)
      else if (device) notify(pcOffline)
      else if (devices) {
        // Another account signed in, or the PC was removed.
        resetContent()
        notify('Sign in with the account that owns this PC.')
        setProblem('expired')
      } else notify('No connection. Reconnecting…')
      retryLater()
    }
    function wake(trigger: 'foreground' | 'network') {
      if (document.visibilityState !== 'visible' || stopped) return
      // A request from before the interruption can hang. Start a fresh one.
      if (timer !== undefined || attempt || waiting) void reconnect()
      else void ref.current?.checkConnection(pc, trigger)
    }
    const foreground = () => wake('foreground')
    const networkBack = () => wake('network')
    // A tap on "Use here" also covers a retry right after it.
    let takeUntil = 0
    async function start() {
      let problem = keyProblem()
      let key: Awaited<ReturnType<typeof pairing>>
      try {
        key = await pairing(pc)
      } catch (error) {
        if (stopped) return
        if (error instanceof KeyUnread) {
          notify('Cannot read this browser’s key. Enable site storage if this stays. Trying again…')
          retryLater()
          return
        }
        problem = keyProblem(error)
      }
      if (stopped) return
      if (!key || key.invite) resetContent()
      if (!key) {
        notify('')
        setPairingCode('')
        setConnectionError(problem)
        return
      }
      const client = ref.current = new Client(
        pc,
        key,
        (r: Response) => {
          if (r.id === 'verify') {
            notify('')
            setPairingCode(r.note ?? '')
          }
          if (r.id === 'quiet' || r.id === 'awake') setPcQuiet(r.id === 'quiet')
          if (r.id === 'ready') {
            rejected = 0
            takeUntil = 0
            setProblem(undefined)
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
            if ((chats.current.size || lastReading.current) &&
                !pruneReadings(rows, chats.current, lastReading.current?.key)) lastReading.current = undefined
            browse((workspace) => {
              if (!workspace || workspace === 'expired') return workspace
              const updated = rows.find((x) => x.id === workspace.id)
              if (workspace.destination) {
                const pane = updated?.panes.find(p => p.id === workspace.destination?.id)
                if (pane?.resumeHere !== workspace.destination.resumeHere ||
                    pane?.generation !== workspace.destination.generation || pane?.name !== workspace.destination.name ||
                    updated?.name !== workspace.name) return 'expired'
                return workspace
              }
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
              lastReading.current = undefined
              setBookmark({})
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
            if (chat) {
              if (!r.error && r.page && (r.page.found || r.page.absent))
                observe(draftIdentity(r.target, r.generation), r.page.messages)
              history.dispatch({ type: 'watch', page: r.error ? undefined : r.page })
            }
            if (r.output !== undefined) display({ output: r.output, olderOutput: r.olderOutput })
          }
        },
        (message, recovery: Recovery) => {
          if (stopped) return
          if (client.readyMs >= STABLE_MS) tries = 0
          rejected = !client.readyMs && message === pcReconnected ? rejected + 1 : 0
          setPcQuiet(false)
          setProblem(recovery === 'expired' || recovery === 'inUse' ? recovery : undefined)
          chats.current.clear()
          lastReading.current = undefined
          setBookmark({})
          updateDrafts()
          confirmation.update()
          resetContent(recovery !== 'stop' && recovery !== 'retry')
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
          notify(rejected >= REJECTIONS
            ? 'The PC does not accept this phone. Check on the PC that it is still paired.' : message)
          // Two open tabs must not take the PC from each other in a loop.
          if (pendingPair(pc) || recovery === 'inUse') return
          retryLater()
        },
        Date.now() < takeUntil,
      )
    }
    takeOver.current = () => {
      setProblem(undefined)
      notify('')
      takeUntil = Date.now() + 30000
      void start()
    }
    document.addEventListener('visibilitychange', foreground)
    window.addEventListener('online', networkBack)
    void start()
    return () => {
      document.removeEventListener('visibilitychange', foreground)
      window.removeEventListener('online', networkBack)
      stopped = true
      attempt?.abort()
      clearTimeout(timer)
      ref.current?.close()
    }
  }, [pc])
  useEffect(() => {
    if (!ready) return
    const requestedView = revision.current
    watching.current = readLive ? 'live' : 'chat'
    const client = ref.current
    const watch = { op: 'watch' as const, ...endpoint, text: watching.current }
    async function subscribe() {
      const r = await client?.request(watch)
      if (!r?.error || requestedView !== revision.current || client !== ref.current) return
      // Without a subscription the view would stay frozen on old content.
      if (r.error === noAnswer) return void subscribe()
      notify(r.error)
    }
    void subscribe()
  }, [ready, target, readLive, w?.id, p?.id, p?.generation])
  function navigate(value?: string, output = false, source?: 'history' | 'create') {
    const restoring = source === 'history'
    if (value === target && (live === output || !p?.history)) return
    const destination = findPane(rows, value)
    const generation = destination.p?.generation
    const key = readingKey(w, p)
    const nextKey = readingKey(destination.w, destination.p)
    if (readLive && key) lastReading.current = { key, bookmark }
    const last = lastReading.current
    setBookmark(restoring && last && nextKey === last.key ? last.bookmark : {})
    if (key && !readLive && history.sections.length) {
      const cache = chats.current
      cache.delete(key)
      cache.set(key, history.snapshot())
      if (cache.size > 4) cache.delete(cache.keys().next().value!)
    }
    if (!restoring) {
      trail.visit({ pc, target: value, generation: destination.w?.saved ? destination.w.generation : generation,
        live: output, saved: source === 'create' ? false : directoryView.saved })
      restoreView(undefined)
    }
    if (value !== target) {
      setControlsOpen(false)
      dispatch({ type: 'navigate', destination: value && draftIdentity(value, generation) })
    }
    browse(undefined)
    choose(undefined)
    resetContent()
    notify('')
    const prior = nextKey && restoring && !output && destination.p?.history && chats.current.get(nextKey)
    if (prior) history.restore(prior)
    setLive(output)
    current.current = value
    identity.current = generation
    pick(value)
  }
  function restoreRoute(route: Route) {
    confirmation.cancel()
    choose(undefined)
    editPool(undefined)
    if (route.pc !== pc) {
      if (pendingPair(pc)) return cancelPairing()
      leave('')
      return
    }
    if (!inventory || !ready || received.current !== inventory.workspaces) {
      pendingRoute.current = route
      return
    }
    const { p: next, w: nextWorkspace } = findPane(rows, route.target)
    const nextGeneration = nextWorkspace?.saved ? nextWorkspace.generation : next?.generation
    const scope = route.recent
    const workspace = scope && rows.find(row => row.id === scope.id)
    if ((route.target && (!next || nextGeneration !== route.generation)) ||
        (scope && (!workspace || recentScope(workspace) !== scope.scope ||
          (scope.resume && next?.resumeHere !== scope.resume)))) {
      trail.visit({ pc }, true)
      restoreView(undefined)
      browse(undefined)
      navigate(undefined, false, 'history')
      notify('Session changed. Check the conversation before sending.')
      return
    }
    directoryView.select(!!route.saved)
    navigate(route.target, !!route.live, 'history')
    browse(workspace && (scope?.resume ? { ...workspace, destination: next } : workspace))
    restoreView({ ...route })
  }
  useLayoutEffect(() => {
    if (!inventory || !ready || !pendingRoute.current) return
    const route = pendingRoute.current
    pendingRoute.current = undefined
    restoreRoute(route)
  })
  useTraversal(restoreRoute, route => {
    if (busy || pressing || poolEdit || creating) return true
    if (route.pc !== pc && (draft || messages.active.files?.length || messages.previous.length || messages.waiting.length)) {
      notify('Keep this PC open or use Back to PCs to review unsent messages.')
      return true
    }
    return false
  })
  function recentList(workspace: Workspace, destination?: Pane) {
    confirmation.cancel()
    choose(undefined)
    notify('')
    trail.visit({ ...trail.current, recent: {
      id: workspace.id, scope: recentScope(workspace), resume: destination?.resumeHere,
    } })
    restoreView(undefined)
    browse({ ...workspace, destination })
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
    if (confirm && (!moves || (held && 'key' in input && input.key === 'escape'))) confirmation.act(command, trigger, undefined, () => void sendKey({ ...command, confirmed: true }, done))
    else void sendKey(command, done)
  }
  async function sendKey(command: Omit<Request, 'id'>, done?: () => void) {
    // The PC refuses requests once too many wait.
    if (!ready || !ref.current || busy || pressing >= 4 || current.current !== target ||
      identity.current !== command.generation) return
    setPressing(n => n + 1)
    const r = await ref.current.request(command)
    setPressing(n => n - 1)
    if (current.current !== target || identity.current !== command.generation) return
    notify(r.error ?? '')
    if (r.error) return
    done?.()
    if (r.output !== undefined && watching.current === 'live') display({ output: r.output, olderOutput: r.olderOutput })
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
    const own = request.anyway !== undefined || (!!p?.draft?.own && p.draft.id === request.draft)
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
          destination={recent.destination}
          confirmResume={confirmation.resume}
          restored={restored}
          close={(message) => {
            confirmation.cancel()
            if (!message && trail.current.recent && trail.back()) return
            trail.visit({ pc, target, generation: w?.saved ? w.generation : p?.generation, live, saved: directoryView.saved }, true)
            browse(undefined)
            notify(message ?? '')
          }}
        />
        {confirmation.dialog}
      </>
    )
  }
  function leavePC(trigger: HTMLButtonElement) {
    if (!draft && !messages.active.files?.length && !messages.previous.length && !messages.waiting.length) {
      if (ready && trail.previous && !trail.previous.pc && trail.back()) return
      return leave('')
    }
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
  const directoryProps: DirectoryProps = {
    view: { ...directoryView, select: update => {
      const saved = typeof update === 'function' ? update(directoryView.saved) : update
      if (saved !== directoryView.saved) {
        trail.visit({ ...trail.current, saved })
        directoryView.select(saved)
      }
    } },
    unread: seen.unread, current: target, rows, note: inventory?.note,
    previous: messages.previous, expired: recent === 'expired', busy: busy || !inventory,
    navigate, create, act: confirmation.act,
    browse: workspace => recentList(workspace),
  }
  const directory = <Directory {...directoryProps} />
  const inChat = ready && w && p && target
  const branch = restored?.target === target && restored?.generation === p?.generation ? restored?.branch : undefined
  function selectAgent(id?: string) {
    if (!target || busy || pressing || trail.current.target !== target) return
    const route = { ...trail.current, generation: p?.generation, branch: id }
    trail.visit(route)
    restoreView(route)
  }
  const showRail = desktop && inChat
  return (
    <section className={'remote-connection' + (showRail ? ' split-view' : '')}>
      <input ref={composer.fileInput} type="file" hidden multiple onChange={e => finishSelection(e.currentTarget)} />
      {confirmation.dialog}
      {poolEdit && (
        <PoolDialog key={poolEdit.pool?.id ?? 'new'} {...poolEdit}
          options={ready ? inventory?.launch?.find(row => row.agent === 'claude-code') : undefined}
          manage={async command => {
            const reply = await ref.current?.request(command) ?? { id: '', error: pcOffline }
            const { launch } = reply
            if (launch) setInventory(now => now && { ...now, launch })
            return reply
          }}
          close={() => editPool(open => open === poolEdit ? undefined : open)} />
      )}
      {showRail && directory}
      <div className="chat-panel" onFocus={makeRoomForEditor}>
        {inChat && (
          <div className="session-bar">
            {!desktop && <PaneDrawer key={inChat} {...directoryProps} />}
            {branch ? <span className="agent-readonly">Read only</span> : <>
              {!w.saved && p.account && (
                <PaneAccounts key={draftIdentity(target, p.generation)} pane={p} busy={busy} refresh={refresh}
                  options={inventory?.launch?.find(row => row.agent === p.agent)}
                  edit={(trigger, pool) => editPool({ trigger, pool })}
                  change={(change, trigger, name) => confirmation.act(paneRequest(w.id, p, {
                    ...change, agent: p.agent, accountRevision: p.account!.revision,
                  }), trigger, name)} />
              )}
              <button
                className="session-toggle"
                aria-expanded={controlsOpen}
                aria-label={controlsOpen ? 'Hide session controls' : 'Show session controls'}
                onClick={() => setControlsOpen(open => !open)}
              >
                {controlsOpen ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
              </button>
            </>}
          </div>
        )}
        {!branch && <SessionHeader
          pc={pc}
          connection={connectionError || problem ? 'Offline' : ready && !pcQuiet ? 'Online' : 'Connecting'}
          workspace={w?.name}
          pane={p}
          busy={busy}
          create={create}
          previous={target && trail.previous?.target ? () => trail.back() : undefined}
          back={target ? () => {
            if (!trail.previous?.target && trail.previous?.pc === pc && trail.back()) return
            navigate()
          } : undefined}
          leave={leavePC}
          commands={commands}
          sendCommand={text => {
            if (w && p?.slash) void act(paneRequest(w.id, p, { op: 'slash.send', text, agent: p.agent, slash: p.slash }))
          }}
        />}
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
                if (!target) trail.visit({ pc }, true)
                else navigate(undefined, false, 'create')
              }
              if (message) notify(message)
            }}
            open={({ workspaceId, paneId }) => {
              directoryView.reveal(workspaceId)
              if (!target && directoryView.saved) trail.visit({ pc }, true)
              navigate(workspaceId + '/' + paneId, false, 'create')
            }}
          />
        )}
        {ready && pcQuiet && (
          <div className="session-notices">
            <div role="status">The PC is not responding. What you see may be out of date.</div>
          </div>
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
        {!branch && recovered.length > 0 && (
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
              <h2>{problem === 'inUse' ? 'In use elsewhere' : problem === 'expired' ? 'Signed out' :
                'Connecting to PC'} · {pc.slice(0, 8)}</h2>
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
                  : problem === 'expired' ? 'Keep this tab open to retain your draft. Return here after signing in.'
                    : 'Your draft is kept in this tab.'}</p>
                {messages.active.files?.map((file, i) => <RecoveredFile key={i} file={file} />)}
                <textarea aria-label="Unsent draft" readOnly value={draft} onFocus={(e) => e.target.select()} />
              </>
            ) : null}
            {connectionError ? (
              <button onClick={(e) => leavePC(e.currentTarget)}>Back to PCs</button>
            ) : problem === 'inUse' ? (
              <button className="primary" onClick={() => takeOver.current()}>Use here</button>
            ) : problem === 'expired' && (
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
            {problem === 'expired' && fallback && (
              <p>
                If the sign-in tab was blocked, allow pop-ups or use this link.{' '}
                <a href="/#reauth" target="_blank" rel="noopener">Open sign-in in a new tab</a>{' '}
                Still signed out here? Copy your draft, then{' '}<a href="/auth/login">sign in in this tab</a>.
              </p>
            )}
          </article>
        ) : !target || !w || !p ? (
          directory
        ) : (
          <AgentLinks.Provider value={{ tree: agentTree, branch, agent: p.agent, busy: busy || !!pressing, select: selectAgent }}>
          {(branch || !readLive && !w.saved) && <Agents key={JSON.stringify([target, p.generation, p.agentTree])}
            client={ref.current!} workspace={w.id} pane={p} branch={branch}
            busy={busy || !!pressing} select={selectAgent} onTree={setAgentTree} />}
          {!branch && <MediaScope key={draftIdentity(target, p.generation)} client={ref.current!}
            workspace={w.id} pane={p} seen={seen} restored={restored}>
            <Chat
              bookmark={bookmark}
              pane={p}
              resumeHere={() => recentList(w, p)}
              saved={w.saved}
              readLive={readLive}
              setMode={(mode) => navigate(target, mode)}
              history={history}
              output={output.output ?? ''}
              boundary={output.olderOutput}
              earlierOutput={offset => ref.current!.request(paneRequest(w.id, p, { op: 'pane.read', offset }))}
              contentError={contentError}
              composer={composer}
              busy={busy}
              commands={commands}
              press={press}
              pressing={pressing > 0}
              act={(command, trigger) => {
                const request: Omit<Request, 'id'> = paneRequest(w.id, p, command)
                if (request.anyway !== undefined) request.confirmed = true
                confirmation.act(request, trigger, undefined, undefined, screen(request))
              }}
            />
          </MediaScope>}
          </AgentLinks.Provider>
        )}
      </div>
    </section>
  )
}
