import { ReplyContext, ReplySource } from './reply'
import { AlertAccount } from './alert-account'
import { SettingsButton, SettingsScope } from './settings'
import { DrawingScope } from './annotate'
import { canStageFiles } from './composer-files'
import { Admin } from './admin'
import { AgentLinks, type AgentChoices } from './activity-rows'
import { Agents } from './agents'
import { mediaInventory } from './media-read'
import type { Reading } from './live-output'
import { remember } from './return'
import { rememberAccountLabels, showsAccountNames, showsNames, updateNames } from './notification-labels'
import { enabledKinds, pushSupport, watchNotices } from './push'
import { pruneReadings, readingKey, trail, useTraversal, type Route } from './navigation'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ChevronLeft, ChevronRight, Ellipsis, Keyboard, MessagesSquare, Search } from 'lucide-react'
import { NAVIGATION, notSent, paneRequest, paneTarget, supported, type Pane, type RemotePool, type Request, type Response, type Workspace } from '../../src/remote/protocol'
import { ManualAnswer } from './manual-answer'
import type { ReadScreen } from './live-screen'
import { pcOffline, pendingPair, type Client, type Recovery } from './client'
import { usePcConnection, usePaneWatch } from './use-pc-connection'
import { MediaScope, useMediaSeen } from './media'
import { headerUsage, PaneAccounts } from './accounts'
import { PoolDialog } from './pools'
import { Chat } from './chat'
import { useCommands, type MenuInput } from './cli'
import { RecoveredFile } from './file-picker'
import { CreateDialog } from './create-dialog'
import type { CreateIntent } from './create'
import { Tasks } from './tasks'
import { PaneDrawer, swipe } from './pane-drawer'
import { Directory, PaneState, paneStatusLabel, type DirectoryProps, useDirectoryView } from './directory'
import { SessionHeader, SessionSheet, AgentButton } from './session-header'
import { recentScope, useSessionConfirmation } from './session-confirmation'
import { PairingApproval } from './pairing-approval'
import { draftIdentity, type Draft } from './drafts'
import { homeScreenApp } from './display'
import { InstallFirst } from './install-card'
import { useUnsaved } from './unsaved'
import { unreachable, useReachable } from './update'
import { useComposer } from './use-composer'
import { RecentSessions } from './recent'
import { useHistory } from './thread'

const wide = window.matchMedia('(min-width: 960px)')
function onWidthChange(update: () => void) {
  wide.addEventListener('change', update)
  return () => wide.removeEventListener('change', update)
}

/** With the quote of a reply, as it would be sent. */
const fullText = (d: Draft) => (d.quote ?? '') + d.text

const previousLabel = ({ status }: Draft) => status === 'draft' ? 'Previous draft'
  : status === 'unsent' ? 'Not sent · Previous message'
  : status === 'sent' ? 'Sent to previous session' : 'Delivery unconfirmed'

function findPane(rows: Workspace[], target?: string) {
  const w = rows.find((x) => x.panes.some((p) => x.id + '/' + p.id === target))
  return { w, p: w?.panes.find((x) => w.id + '/' + x.id === target) }
}

export function Session({ pc, leave, incoming }: { incoming?: { notice?: string; alertAccount?: string; adminWait?: string }; pc: string; leave: (message: string) => void }) {
  const ref = useRef<Client | null>(null)
  const noticeChecks = useRef<(ReturnType<typeof watchNotices> & { client: Client; revision: number }) | undefined>(undefined)
  const stopChecks = useCallback(() => {
    noticeChecks.current?.stop()
    noticeChecks.current = undefined
  }, [])
  useEffect(() => stopChecks, [pc, stopChecks])
  const refresh = useCallback(() => { void ref.current?.request({ op: 'account.refresh' }) }, [])
  const { ready, connectionError, problem, pcQuiet, takeOver, pairingCode, fallback, showFallback } =
    usePcConnection(pc, ref, { receive, disconnected, resetContent, notify: message => notify(message) })
  const [inventory, setInventory] = useState<Pick<Response,
    'workspaces' | 'launch' | 'note' | 'tasksAvailable' | 'taskControlAvailable' |
    'settingsAvailable' | 'desktopVersion' | 'splitResumeAvailable' | 'resumeCatalogAvailable' |
    'admin' | 'alertAccounts' | 'adminWait'>>()
  const rows = inventory?.workspaces ?? []
  useEffect(() => {
    if (pushSupport() === 'ready' && Notification.permission === 'granted')
      void enabledKinds(pc).catch(() => {})
  }, [pc])
  const [labels, setLabels] = useState(false)
  const [accountLabels, setAccountLabels] = useState(false)
  useEffect(() => {
    if (pushSupport() !== 'ready') return
    const refresh = () => {
      void showsNames(pc).then(setLabels).catch(() => setLabels(false))
      void showsAccountNames(pc).then(setAccountLabels).catch(() => setAccountLabels(false))
    }
    if (Notification.permission === 'granted') refresh()
    window.addEventListener('notification-labels', refresh)
    return () => window.removeEventListener('notification-labels', refresh)
  }, [pc])
  useEffect(() => {
    if (labels && inventory?.workspaces && Notification.permission === 'granted') updateNames(pc, inventory.workspaces)
  }, [pc, labels, inventory?.workspaces])
  useEffect(() => {
    if (accountLabels && inventory?.alertAccounts && Notification.permission === 'granted')
      rememberAccountLabels(pc, inventory.alertAccounts)
  }, [pc, accountLabels, inventory?.alertAccounts])
  const received = useRef<Workspace[]>(undefined)
  // Outlives the inventory, to say which pane a draft belongs to while signed out.
  const paneNames = useRef(new Map<string, string>())
  const [recent, browse] = useState<(Workspace & { destination?: Pane }) | 'expired'>()
  const [target, pick] = useState<string>()
  const [controls, showControls] = useState<HTMLButtonElement>()
  const [live, setLive] = useState(false)
  const seen = useMediaSeen()
  const directoryView = useDirectoryView()
  const [railHidden, setRailHidden] = useState(false)
  const desktop = useSyncExternalStore(onWidthChange, () => wide.matches)
  const [notice, notify] = useState('')
  const [acting, lock] = useState(false)
  const [submittedForm, markSubmitted] = useState<string>()
  const questionSending = useRef(false)
  const [creating, choose] = useState<CreateIntent>()
  const [poolEdit, editPool] = useState<{ trigger: HTMLButtonElement; pool?: RemotePool }>()
  const [output, display] = useState<{ output?: string; olderOutput?: number }>({})
  const identity = useRef<string | undefined>(undefined)
  const { w, p } = findPane(rows, target)
  const [contentError, setContentError] = useState('')
  const endpoint = paneTarget(w?.id, p)
  // Async callbacks need the latest selection even before React re-renders.
  const current = useRef(target)
  const confirmation = useSessionConfirmation(rows, act, notify)
  const commands = useCommands(ref, w, p)
  // Read the original pane even when its live output is hidden in Chat.
  function screen({ workspaceId, paneId, generation, anyway }: Pick<Request, 'workspaceId' | 'paneId' | 'generation' | 'anyway'>, manual?: true) {
    // Older peers reject unknown combinations of fields. Only ask for a
    // read bound to the exact offer when this desktop advertises it.
    const pinned = anyway !== undefined && p?.anyway?.pinned
    return async () => {
      if (!ref.current || identity.current !== generation) return { id: '' }
      const reply = await ref.current.request({
        op: 'pane.read', workspaceId, paneId, generation, manual: pinned || manual, anyway: pinned ? anyway : undefined,
      })
      if (pinned && reply.generation !== generation) return { id: '' }
      return reply
    }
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
  const [answer, setAnswer] = useState<{ trigger: HTMLButtonElement; read: ReadScreen; agent: string; enterFrom?: string }>()
  const { messages, dispatch, sending, composer, finishSelection, update: updateDrafts, observe } = useComposer({
    client: ref, workspace: w, pane: p, notify, expectMenu,
    confirm: (command, trigger, send) => confirmation.act(command, trigger, undefined, send, screen(command)),
    selected: () => current.current === target && identity.current === p?.generation,
    paused: !ready || acting || !!creating || !!confirmation.dialog || !!answer || !!pressing,
  })
  const busy = acting || sending
  const draft = messages.active.text
  const unsent = !!(draft || messages.active.quote || messages.active.files?.length || messages.previous.length || messages.waiting.length)
  useUnsaved(unsent || busy || !!pressing || !!pairingCode)
  const canChat = !!p && (p.history || (!w?.saved && supported(p.agent)))
  // A fresh agent can show Chat while its first transcript is still pending.
  const readLive = !canChat || live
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
  const [alertId, showAccount] = useState<string>()
  const pendingRoute = useRef(trail.current.adminWait || trail.current.alertAccount || trail.current.notice || trail.current.recentId || trail.current.target || trail.current.recent || trail.current.saved ? trail.current : undefined)
  const [agentTree, setAgentTree] = useState<AgentChoices>()
  const [restored, restoreView] = useState<Route>()
  function resetContent(resume = false) {
    history.search(false)
    confirmation.cancel()
    showControls(undefined)
    setAnswer(undefined)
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
  function receive(r: Response) {
    if (r.id === 'ready') confirmation.update()
    if (r.id === 'awake') void noticeChecks.current?.check()
    if (r.workspaces) {
      const client = ref.current
      const revision = r.noticesRevision
      if (client && revision !== undefined && Number.isSafeInteger(revision)) {
        if (noticeChecks.current?.client !== client) {
          stopChecks()
          noticeChecks.current = { client, revision: -1, ...watchNotices(pc, client, () => ref.current === client) }
        }
        if (noticeChecks.current.revision !== revision) {
          noticeChecks.current.revision = revision
          void noticeChecks.current.check()
        }
      }
      const rows = received.current = r.workspaces
      // Panes that are gone keep their name for the drafts recovered from them.
      for (const w of rows) for (const p of w.panes)
        paneNames.current.set(draftIdentity(w.id + '/' + p.id, p.generation), w.name + ' · ' + p.name)
      if (ref.current) mediaInventory(ref.current, rows)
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
      const { p, w } = findPane(rows, current.current)
      setAnswer(open => open && !w?.saved && p?.agent === open.agent && p.phase !== 'exited' ? open : undefined)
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
      setInventory({
        workspaces: rows, launch: r.launch, note: r.note, admin: r.admin, adminWait: r.adminWait,
        tasksAvailable: r.tasksAvailable, taskControlAvailable: r.taskControlAvailable,
        settingsAvailable: r.settingsAvailable, desktopVersion: r.desktopVersion,
        splitResumeAvailable: r.splitResumeAvailable, resumeCatalogAvailable: r.resumeCatalogAvailable,
        alertAccounts: r.alertAccounts,
      })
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
  }
  function disconnected(recovery: Recovery) {
    stopChecks()
    chats.current.clear()
    lastReading.current = undefined
    setBookmark({})
    updateDrafts()
    confirmation.update()
    resetContent(recovery !== 'stop' && recovery !== 'retry')
    browse((workspace) => workspace ? 'expired' : undefined)
    choose(undefined)
    received.current = undefined
    setInventory(undefined)
  }
  usePaneWatch(ref, ready, endpoint, !readLive && !p?.history ? 'pending' : readLive, revision, watching, notify)

  function navigate(value?: string, output = false, source?: 'history' | 'create') {
    const restoring = source === 'history'
    if (value === target && (live === output || !canChat)) return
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
    showAccount(route.alertAccount)
    if (route.adminWait) {
      // The approval UI always comes from the current authenticated PC.
      // A stale link must never grant access or supply an approval handle.
      if (trail.current.adminWait) trail.visit({ pc }, true)
      notify(!inventory.admin?.request ? 'This administrator request is no longer pending.' :
        inventory.adminWait && route.adminWait !== inventory.adminWait ?
          'This administrator request ended. A different request is now pending.' :
          'Review the current administrator request on this PC.')
      return
    }
    if (route.alertAccount) {
      if (trail.current.alertAccount) trail.visit({ pc }, true)
      return
    }
    if (route.notice) {
      const workspace = rows.find(row => !row.saved && row.panes.some(pane => pane.notice === route.notice))
      const pane = workspace?.panes.find(pane => pane.notice === route.notice)
      if (!pane?.generation || !workspace) {
        trail.visit({ pc }, true)
        restoreView(undefined)
        browse(undefined)
        navigate(undefined, false, 'history')
        notify('This chat is no longer available on the PC.')
        return
      }
      route = { pc, target: workspace.id + '/' + pane.id, generation: pane.generation }
      trail.visit(route, true)
    }
    if (route.recentId) {
      const row = rows.find(w => w.id === route.recentId)
      route = { ...route, recentId: undefined, recent: row && { id: row.id, scope: recentScope(row) } }
      trail.visit(route, true)
    }
    const { p: next, w: nextWorkspace } = findPane(rows, route.target)
    const nextGeneration = nextWorkspace?.saved ? nextWorkspace.generation : next?.generation
    if (route.reloading) {
      // The desktop rotates saved-workspace permissions at disconnect.
      // Its pane ID contains a separate, stable snapshot identity.
      route = { ...route, reloading: undefined,
        generation: nextWorkspace?.saved && next ? nextGeneration : route.generation }
      trail.visit(route, true)
    }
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
    navigate(route.target, route.live, 'history')
    browse(workspace && (scope?.resume ? { ...workspace, destination: next } : workspace))
    restoreView({ ...route })
  }
  const handled = useRef<typeof incoming>(undefined)
  const [surface, resetSurface] = useState(0)
  useLayoutEffect(() => {
    if (incoming && incoming !== handled.current && !busy && !pressing) {
      handled.current = incoming
      // Reset the components that own dialogs, even when re-opening
      // this same pane. Composer drafts and transport live above this key.
      resetSurface(value => value + 1)
      history.search(false)
      showControls(undefined)
      setAnswer(undefined)
      setAgentTree(undefined)
      menuUntil.current = 0
      pendingRoute.current = { pc, ...incoming }
      if (!incoming.alertAccount && !incoming.adminWait) trail.visit(pendingRoute.current)
    }
    if (!inventory || !ready || !pendingRoute.current) return
    const route = pendingRoute.current
    pendingRoute.current = undefined
    restoreRoute(route)
  })
  useTraversal(restoreRoute, route => {
    const back = document.querySelector<HTMLButtonElement>('.chat-search [data-search-back]')
    if(back){back.click();return true}
    if (busy || pressing || poolEdit || creating) return true
    if (route.pc !== pc && unsent) {
      notify('Keep this PC open or use Back to PCs to review unsent messages.')
      return true
    }
    return false
  })
  function recentList(workspace: Workspace, destination?: Pane) {
    showControls(undefined)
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
    if (p?.questionForm) {
      menuUntil.current = 0
      return
    }
    if (!menuId || Date.now() > menuUntil.current) return
    menuUntil.current = 0
    navigate(target, true)
  }, [menuId, p?.questionForm?.token])

  async function sendQuestion(request: Omit<Request, 'id'>) {
    const client = ref.current
    const token = request.formToken
    if (!client || !ready || pcQuiet || busy || pressing || readLive || document.hidden ||
        !token || questionSending.current || submittedForm === token || current.current !== target) return
    // The watch can already have replaced this form before React updates the button.
    const latest = findPane(received.current ?? [], target)
    if (!latest.p || latest.w?.saved || latest.p.generation !== request.generation ||
        latest.p.agent !== request.agent || latest.p.questionForm?.token !== token ||
        latest.p.action !== request.action || latest.p.phase === 'exited') {
      notify('Question changed. Check the current choices.')
      return
    }
    const start = revision.current
    questionSending.current = true
    markSubmitted(token)
    lock(true)
    notify('')
    try {
      const result = await client.request(request)
      if (client !== ref.current || current.current !== target || revision.current !== start ||
          identity.current !== request.generation) return
      const next = findPane(received.current ?? [], target).p?.questionForm
      if (next && next.token !== token) return
      if (result.delivery === 'unsent') markSubmitted(undefined)
      notify(result.error || result.note || '')
    } finally {
      questionSending.current = false
      lock(false)
    }
  }
  // Unknown CLI screens use the manual channel. Never reinterpret an old
  // menu token or send an arrow to a different prompt after a redraw.
  const checkingKey = useRef(false)
  async function manualArrow(key: 'up' | 'down', trigger: HTMLButtonElement) {
    if (!p || !w || checkingKey.current || !output.output || !ref.current) return
    const client = ref.current
    checkingKey.current = true
    setPressing(n => n + 1)
    try {
      const fresh: Response = await screen(endpoint, true)()
      if (client !== ref.current || current.current !== target || identity.current !== p.generation ||
          !trigger.isConnected || document.hidden || watching.current !== 'live') return
      if (fresh.error || !fresh.manualView || fresh.output !== output.output || fresh.codeEntry) {
        notify(fresh.error || 'Screen changed or unavailable. Review Live output or open the keyboard controls.')
        return
      }
      await sendKey(paneRequest(w.id, p, {
        op: 'menu.key', agent: p.agent, menu: 'manual', view: fresh.manualView, key,
      }))
    } finally {
      checkingKey.current = false
      setPressing(n => n - 1)
    }
  }
  function press(input: MenuInput, trigger: HTMLButtonElement, done?: () => void) {
    if (!w || !p?.menu) return
    const { id: menu, view, confirm, held } = p.menu
    if (held === 'other' && 'key' in input) {
      if (input.key === 'up' || input.key === 'down') return void manualArrow(input.key, trigger)
      if (input.key === 'enter') {
        menuUntil.current = 0
        setAnswer({ trigger, agent: p.agent, read: screen(endpoint, true), enterFrom: output.output })
        return
      }
    }
    const command = paneRequest(w.id, p, { op: 'menu.key', agent: p.agent, menu, view, ...input })
    const moves = 'key' in input && NAVIGATION.includes(input.key)
    if (confirm && (!moves || (held && 'key' in input && input.key === 'escape')))
      confirmation.act(command, trigger, undefined, () => void sendKey({ ...command, confirmed: true }, done), screen(command))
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
    if (r.error) return r
    done?.()
    if (r.output !== undefined && watching.current === 'live') display({ output: r.output, olderOutput: r.olderOutput })
    if (command.menu === 'manual') return r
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
    if ((op === 'draft.send' || op === 'draft.clear') && target && !(r.error && (op === 'draft.clear' || notSent(r)))) dispatch({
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
  function leavePC(trigger: HTMLButtonElement) {
    if (!unsent) {
      if (ready && trail.previous && !trail.previous.pc && trail.back()) return
      return leave('')
    }
    const origins = new Set([messages.active, ...messages.previous, ...messages.waiting].map(d => d.origin))
    const panes = rows.flatMap(workspace => workspace.panes
      .filter(pane => origins.has(draftIdentity(workspace.id + '/' + pane.id, pane.generation)))
      .map(pane => pane.name))
    const names = panes.slice(0, 2).join(', ') + (panes.length > 2 ? ' and ' + (panes.length - 2) + ' more' : '')
    confirmation.ask({
      trigger, title: 'Discard local drafts and leave?', target: 'PC · ' + pc.slice(0, 8) + (names ? ' · ' + names : ''),
      detail: 'Leaving discards unsent drafts and recovered text from this tab. The PC keeps your conversation history.',
      action: 'Discard and leave', accept: () => leave(''),
    })
  }
  // An iPhone app cannot open a second window for this, and going to the
  // sign-in page unloads this one.
  const { checking, reachable } = useReachable()
  async function signInHere(trigger: HTMLButtonElement) {
    const go = () => {
      if (pendingRoute.current) remember(pendingRoute.current)
      location.assign('/auth/login')
    }
    if (checking) return
    if (!await reachable()) return notify(unreachable)
    if (!unsent) return go()
    confirmation.ask({
      trigger, title: 'Discard local drafts and sign in?', target: 'PC · ' + pc.slice(0, 8),
      detail: 'Copy unsent text first. Signing in here discards drafts, selected files and recovered text. ' +
        'The PC keeps your conversation history.',
      action: 'Discard and sign in', accept: go,
    })
  }
  async function copy(text: string, name: string) {
    try {
      await navigator.clipboard.writeText(text)
      notify(name + ' copied.')
    } catch {
      notify('Select the read-only text and copy it manually.')
    }
  }
  function cancelPairing() {
    // Home clears this tab's invitation and disables automatic reconnect.
    leave('Pairing cancelled. Connect with a saved key or a new code.')
  }
  // Signing in unloads an iPhone app, so everything that is lost must be in view.
  // The disconnect has already moved held messages to `previous`.
  const lastChance = problem === 'expired' && homeScreenApp()
  const kept = lastChance ? [messages.active, ...messages.previous].filter(d => d.text || d.quote || d.files?.length) : []
  const recovered = lastChance ? [] : messages.previous.filter((d) => !d.origin)
  const directoryProps: DirectoryProps = {
    view: { ...directoryView, select: update => {
      const saved = typeof update === 'function' ? update(directoryView.saved) : update
      if (saved !== directoryView.saved) {
        trail.visit({ ...trail.current, saved })
        directoryView.select(saved)
      }
    } },
    tasks: ready && ref.current && inventory
      ? { client: ref.current, control: inventory.taskControlAvailable, available: inventory.tasksAvailable === true, quiet: pcQuiet } : undefined,
    unread: seen.unread, current: target, rows, note: inventory?.note,
    previous: messages.previous, expired: recent === 'expired', busy: busy || !inventory,
    navigate, create, act: confirmation.act,
    browse: workspace => recentList(workspace),
  }
  const directory = <Directory {...directoryProps} />
  const inChat = ready && w && p && target
  const account = p?.account && inventory?.launch?.find(row => row.agent === p.agent)
    ?.accounts.find(row => row.id === p.account?.current)
  const usage = account?.usage
  const quota = account && <span className="session-quota" title={usage?.fiveHour || usage?.sevenDay ? 'Percentage used' : 'Usage unavailable'}>
    {headerUsage(usage)}
  </span>
  const branch = restored?.target === target && restored?.generation === p?.generation ? restored?.branch : undefined
  function selectAgent(id?: string) {
    if (!target || busy || pressing || trail.current.target !== target) return
    history.search(false)
    const route = { ...trail.current, generation: p?.generation, branch: id }
    trail.visit(route)
    restoreView(route)
  }
  function backToChat() {
    // Restore the reader's place when Live output was opened from this chat.
    const prior = trail.previous
    if (prior && prior.pc === pc && prior.target === target && prior.generation === p?.generation &&
      !prior.live && !prior.branch && !prior.recent && !prior.media && trail.back()) return
    navigate(target, false)
  }
  function backToWorkspaces() {
    if (!trail.previous?.target && trail.previous?.pc === pc && trail.back()) return
    navigate()
  }
  // Native modal dialogs make the chat inert. Keep action results in the
  // active surface, including when a reply arrives after closing the sheet.
  const notices = <>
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
  </>
  const showRail = desktop && (!recent || recent === 'expired') && inChat
  const railHandle = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const button = railHandle.current
    if (!showRail || !button) return
    // Chromium can suppress the click immediately after a swipe. Handle a
    // single tap directly and cancel its compatibility click to avoid toggling twice.
    let start: Touch | undefined
    function begin(e: TouchEvent) {
      start = e.touches.length === 1 ? e.touches[0] : undefined
    }
    function end(e: TouchEvent) {
      const from = start
      start = undefined
      const to = e.changedTouches[0]
      if (!from || !to || e.touches.length || !e.cancelable) return
      e.preventDefault()
      if (Math.hypot(to.clientX - from.clientX, to.clientY - from.clientY) < 12)
        setRailHidden(hidden => !hidden)
    }
    button.addEventListener('touchstart', begin, { passive: true })
    button.addEventListener('touchend', end, { passive: false })
    return () => {
      button.removeEventListener('touchstart', begin)
      button.removeEventListener('touchend', end)
    }
  }, [showRail])
  const connectionPanel = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!showRail || !connectionPanel.current) return
    return swipe(connectionPanel.current, () => setRailHidden(false), () => setRailHidden(true))
  }, [showRail])
  const adminPanel = ready && ref.current && <Admin client={ref.current} admin={inventory?.admin} quiet={pcQuiet} />
  if (recent && recent !== 'expired' && ready && ref.current) {
    return (
      <>
        {adminPanel}
        <RecentSessions
          client={ref.current}
          workspace={recent}
          destination={recent.destination}
          confirmResume={confirmation.resume}
          restored={restored}
          close={(resumed) => {
            confirmation.cancel()
            if (!resumed && trail.current.recent && trail.back()) return
            trail.visit({ pc, target, generation: w?.saved ? w.generation : p?.generation, live, saved: directoryView.saved }, true)
            browse(undefined)
            notify('')
          }}
        />
        {confirmation.dialog}
      {alertId && <AlertAccount row={ready ? inventory?.alertAccounts?.find(a => a.id === alertId) : undefined}
        close={() => showAccount(undefined)} />}
      </>
    )
  }
  const railLabel = railHidden ? 'Show workspace sidebar' : 'Hide workspace sidebar'
  return (
    <section ref={connectionPanel} className={'remote-connection' + (showRail ? ' split-view' : '')}>
      <SettingsScope key={surface} value={ready && inventory ? {
        client: inventory.settingsAvailable ? ref.current ?? undefined : undefined,
        version: inventory.desktopVersion, pc, alertAccounts: inventory.alertAccounts,
      } : undefined}>
      <DrawingScope origin={inChat && !branch ? JSON.stringify([pc, target, p.generation]) : undefined}
        attach={inChat && !branch && canStageFiles(p) && !composer.sending && !draft.trimStart().startsWith('/')
          ? composer.attachMarked : undefined}>
      <input ref={composer.fileInput} type="file" hidden multiple onChange={e => finishSelection(e.currentTarget)} />
      {confirmation.dialog}
      {alertId && <AlertAccount row={ready ? inventory?.alertAccounts?.find(a => a.id === alertId) : undefined}
        close={() => showAccount(undefined)} />}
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
      {showRail && <>
        <div className="rail-slide" id="workspace-sidebar" inert={railHidden}>{directory}</div>
        <div className="rail-edge">
          <button ref={railHandle} type="button" aria-label={railLabel} title={railLabel} aria-expanded={!railHidden}
            aria-controls="workspace-sidebar" onClick={() => setRailHidden(hidden => !hidden)}>
            {railHidden ? <ChevronRight size={19} /> : <ChevronLeft size={19} />}
          </button>
        </div>
      </>}
      <div className="chat-panel">
        {inChat && (
          <div className="session-bar">
            {!desktop && <PaneDrawer key={inChat} {...directoryProps} allWorkspaces={() => navigate()} />}
            {branch ? <><span className="agent-readonly">Read only</span>{quota}
              {directoryProps.tasks?.available && <Tasks {...directoryProps.tasks} scope={{ workspaceId: w.id, paneId: p.id, generation: p.generation, branch }} />}</> : <>
              <button className="session-toggle" aria-label="Show session controls" aria-haspopup="dialog"
                aria-description={p.name + ' · ' + paneStatusLabel(p)} aria-expanded={!!controls} onClick={e => showControls(e.currentTarget)}>
                <span className="session-heading"><b title={p.name}>{p.name}</b>{quota}</span>
                <span className="session-meta">
                  <PaneState pane={p} compact />
                  {account && <bdi>{account.name}</bdi>}
                  {(readLive || p.model) && <span>{readLive ? 'Live output' :
                    [p.model?.name, p.model?.effort].filter(Boolean).join(' · ')}</span>}
                  {account?.name !== w.name && <span className="session-workspace">{w.name}</span>}
                </span>
              </button>
              {readLive && canChat && <button aria-label="Back to chat" title="Back to chat"
                disabled={busy || !!pressing} onClick={backToChat}><MessagesSquare size={18} /><span>Back to chat</span></button>}
              {readLive && !w.saved && supported(p.agent) && p.phase !== 'exited' &&
                <button aria-label="Answer with keyboard" title="Answer with keyboard" aria-haspopup="dialog"
                  disabled={busy || !!pressing} onClick={e => {
                    menuUntil.current = 0
                    setAnswer({ trigger: e.currentTarget, read: screen(endpoint, true), agent: p.agent })
                  }}><Keyboard size={19} aria-hidden="true" /></button>}
              <AgentButton tree={agentTree} busy={busy || !!pressing} />
              <button className="session-more" aria-label="More session actions" aria-haspopup="dialog"
                onClick={e => showControls(e.currentTarget)}><Ellipsis size={20} aria-hidden="true" /></button>
            </>}
          </div>
        )}
        {inChat && answer && !branch && (
          <ManualAnswer enterFrom={answer.enterFrom} trigger={answer.trigger} read={answer.read} pane={p} close={() => setAnswer(undefined)}
            press={(input, view, confirmed) => sendKey(paneRequest(w.id, p, {
              op: 'menu.key', agent: p.agent, menu: 'manual', view, ...input, confirmed,
            }))} />
        )}
        {!branch && !inChat && <SessionHeader pc={pc} busy={busy} leave={leavePC}
          back={target ? backToWorkspaces : undefined}
          connection={problem === 'inUse' ? 'In use' : connectionError || problem ? 'Offline' : ready && !pcQuiet ? 'Online' : 'Connecting'} />}
        {creating && ready && ref.current && (
          <CreateDialog
            intent={creating}
            canResume={inventory?.splitResumeAvailable === true}
            catalog={inventory?.resumeCatalogAvailable === true}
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
            open={({ workspaceId, paneId, generation }) => {
              choose(undefined)
              if (generation) {
                const latest = findPane(received.current ?? [], workspaceId + '/' + paneId)
                if (latest.w?.saved || latest.p?.generation !== generation) {
                  notify('Pane changed. Refresh the session list and try again.')
                  return
                }
              }
              directoryView.reveal(workspaceId)
              if (!target && directoryView.saved) trail.visit({ pc }, true)
              navigate(workspaceId + '/' + paneId, undefined, 'create')
            }}
          />
        )}
        {adminPanel}
        {!controls && notices}
        {!branch && recovered.length > 0 && (
          <div className="previous">
            {recovered.map((m, i) => (
              <details key={recovered.length - i}>
                <summary>
                  {previousLabel(m)}
                </summary>
                {m.files?.map((file, i) => <RecoveredFile key={i} file={file} />)}
                {fullText(m) && <button onClick={() => void copy(fullText(m), 'Previous text')}>Copy text</button>}
                <small>Read only</small>
                <textarea aria-label="Previous message" readOnly value={fullText(m)} onFocus={(e) => e.target.select()} />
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
            ) : problem && (
              <h2>{problem === 'inUse' ? 'In use elsewhere' : 'Signed out'} · {pc.slice(0, 8)}</h2>
            )}
            {!connectionError && pendingPair(pc) && (
              <>
                <p>If the code does not appear, cancel and get a fresh QR code.</p>
                <InstallFirst />
                <button onClick={cancelPairing}>Cancel pairing</button>
              </>
            )}
            {lastChance ? kept.length > 0 && (
              <>
                <p>Copy your unsent text before you sign in. Signing in here discards it, and selected files too.</p>
                {kept.map((d, i) => {
                  const pane = paneNames.current.get(d.origin ?? d.from ?? '') ?? 'Unknown pane'
                  return (
                    <div key={i} className="unsent-draft" role="group" aria-label={pane}>
                      <small>{d.origin && d.status === 'draft' ? 'Unsent draft' : previousLabel(d)} · {pane} · Read only</small>
                      {d.files?.map((file, i) => <RecoveredFile key={i} file={file} />)}
                      {fullText(d) && <>
                        <textarea aria-label="Unsent draft" readOnly value={fullText(d)} onFocus={(e) => e.target.select()} />
                        <button onClick={() => void copy(fullText(d), 'Draft')}>Copy draft</button>
                      </>}
                    </div>
                  )
                })}
              </>
            ) : (draft || messages.active.files?.length) ? (
              <>
                <p>{connectionError
                  ? 'Copy your draft before pairing again.'
                  : problem === 'expired' ? 'Keep this tab open to retain your draft. Return here after signing in.'
                    : 'Your draft is kept in this tab.'}</p>
                {messages.active.files?.map((file, i) => <RecoveredFile key={i} file={file} />)}
                {draft && <label className="unsent-draft">
                  <small>Unsent draft · Read only</small>
                  <textarea aria-label="Unsent draft" readOnly value={draft} onFocus={(e) => e.target.select()} />
                </label>}
                {draft && <button onClick={() => void copy(draft, 'Draft')}>Copy draft</button>}
              </>
            ) : null}
            {connectionError ? (
              <button onClick={(e) => leavePC(e.currentTarget)}>Back to PCs</button>
            ) : problem === 'inUse' ? (
              <>
                <p>Using this PC here will disconnect the other tab or phone.</p>
                <button className="primary" onClick={() => takeOver.current()}>Use here</button>
              </>
            ) : lastChance ? (
              <button className="primary" onClick={e => void signInHere(e.currentTarget)}>
                {checking ? 'Checking…' : 'Sign in here'}
              </button>
            ) : problem === 'expired' && (
              <button className="primary"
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
                <a href="/#reauth" target="_blank" rel="noopener">Open sign-in in a new tab</a>
              </p>
            )}
            {problem === 'expired' && fallback && (
              <p>
                If that fails, copy your draft first.
                <a href="/auth/login">Sign in in this tab</a>
              </p>
            )}
          </article>
        ) : !target || !w || !p ? (
          directory
        ) : (
          <AgentLinks.Provider value={{ tree: agentTree, branch, agent: p.agent, busy: busy || !!pressing, select: selectAgent }}>
          <ReplySource.Provider value={branch && (agentTree?.nodes.find(a => a.id === branch)?.title || 'agent')}>
          <ReplyContext.Provider value={branch && !busy && !pressing && !w.saved && supported(p.agent) &&
            !p.menu && !p.question && p.input !== 'answer' && p.phase !== 'exited' && !draft.trimStart().startsWith('/')
            ? prefix => { composer.reply(prefix); if (readLive) navigate(target, false); else selectAgent() } : undefined}>
          {(branch || !readLive && !w.saved) && <Agents key={JSON.stringify([target, p.generation, p.agentTree])}
            client={ref.current!} workspace={w.id} pane={p} branch={branch}
            busy={busy || !!pressing} select={selectAgent} onTree={setAgentTree} />}
          </ReplyContext.Provider>
          </ReplySource.Provider>
          {!branch && <MediaScope key={draftIdentity(target, p.generation)} client={ref.current!}
            workspace={w.id} pane={p} seen={seen} restored={restored} sections={history.sections}>
            {controls && <SessionSheet trigger={controls} close={() => showControls(undefined)}
              pane={p} workspace={w.name} busy={busy} commands={commands}
              saved={w.saved} readLive={readLive} setMode={mode => navigate(target, mode)}
              resumeHere={() => recentList(w, p)} pressing={!!pressing}
              tree={agentTree} create={create}
              act={op => confirmation.act(paneRequest(w.id, p, { op }), controls, undefined, undefined, screen(endpoint))}
              previous={target && trail.previous?.target ? () => trail.back() : undefined}
              back={backToWorkspaces}
              sendCommand={text => {
                if (p.slash) void act(paneRequest(w.id, p, { op: 'slash.send', text, agent: p.agent, slash: p.slash }))
              }}>
              {!readLive && p.history && <button onClick={()=>{showControls(undefined);history.search(true)}}>
                <Search size={19} aria-hidden="true"/>Search in chat
              </button>}
              {!w.saved && p.beforeSignIn && <>
                <p role="status">Started before sign-in. Desktop tools are limited.
                  {!p.resumeHere && ' Wait for an idle pane with an empty message field.'}</p>
                <button disabled={busy || !!pressing || !p.resumeHere} aria-haspopup="dialog"
                  onClick={() => {
                    if (!p.resumeHere) return
                    showControls(undefined)
                    confirmation.act({ ...paneRequest(w.id, p, { op: 'pane.desktop', confirmed: true }),
                      action: p.resumeHere }, controls)
                  }}>Move to desktop</button>
              </>}
              {notices}
              {!w.saved && supported(p.agent) && p.phase !== 'exited' && (
                <button aria-haspopup="dialog" disabled={busy || !!pressing}
                  onClick={() => {
                    showControls(undefined)
                    // A late slash menu must not take over while answering.
                    menuUntil.current = 0
                    setAnswer({ trigger: controls, read: screen(endpoint, true), agent: p.agent })
                  }}>
                  <Keyboard size={19} aria-hidden="true" />Answer
                </button>
              )}
              {!w.saved && p.account && (
                <PaneAccounts key={draftIdentity(target, p.generation)} pane={p} busy={busy} refresh={refresh}
                  options={inventory?.launch?.find(row => row.agent === p.agent)}
                  edit={(trigger, pool) => editPool({ trigger, pool })}
                  change={(change, trigger, name) => confirmation.act(paneRequest(w.id, p, {
                    ...change, agent: p.agent, accountRevision: p.account!.revision,
                  }), trigger, name)} />
              )}
              {directoryProps.tasks?.available && <Tasks {...directoryProps.tasks} scope={{ workspaceId: w.id, paneId: p.id, generation: p.generation }} />}
              <SettingsButton />
            </SessionSheet>}
            <Chat
              online={!pcQuiet}
              bookmark={bookmark}
              pane={p}
              saved={w.saved}
              readLive={readLive}
              setMode={(mode) => navigate(target, mode)}
              history={history}
              output={output.output ?? ''}
              boundary={output.olderOutput}
              earlierOutput={offset => ref.current!.request(paneRequest(w.id, p, { op: 'pane.read', offset }))}
              newSession={trigger => create({ op: 'session.create', trigger, fromChat: true })}
              contentError={contentError}
              composer={composer}
              busy={busy}
              questionBusy={!!submittedForm && submittedForm === p.questionForm?.token}
              commands={commands}
              press={press}
              pressing={pressing > 0}
              act={(command, trigger) => {
                const request: Omit<Request, 'id'> = paneRequest(w.id, p, command)
                if (command.op === 'question.open' || command.op === 'question.submit') return void sendQuestion(request)
                if (request.anyway !== undefined) request.confirmed = true
                confirmation.act(request, trigger, undefined, undefined, screen(request))
              }}
            />
          </MediaScope>}
          </AgentLinks.Provider>
        )}
      </div>
      </DrawingScope></SettingsScope>
    </section>
  )
}
