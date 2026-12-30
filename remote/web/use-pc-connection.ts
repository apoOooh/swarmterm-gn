import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { Response, paneTarget } from '../../src/remote/protocol'
import { keepStorage } from './display'
import { offerInstall } from './install'
import {
  Client, keyProblem, KeyUnread, listDevices, noAnswer, pairing, pcOffline, pcReconnected, pendingPair, sessionExpired, type Recovery,
} from './client'

// Most drops are over at once. Slow down only while they are not.
const RETRY_MS = [500, 1000, 2000, 3000, 5000]
const STABLE_MS = 10000
// The PC drops a phone whose key it no longer accepts, and restarts its own
// connection each time. Ask rarely once that is the likely cause.
const REJECTED_MS = 15000
const REJECTIONS = 4

type Events = {
  receive: (reply: Response) => void
  disconnected: (recovery: Recovery) => void
  resetContent: () => void
  notify: (message: string) => void
}

// View updates must not restart pairing or replace a socket. Dispatch only
// into the latest committed view, including after a foreground reconnect.
export function usePcConnection(pc: string, ref: RefObject<Client | null>, callbacks: Events) {
  const events = useRef(callbacks)
  useLayoutEffect(() => { events.current = callbacks })
  const [ready, setReady] = useState(false)
  const [connectionError, setConnectionError] = useState('')
  const [problem, setProblem] = useState<'expired' | 'inUse'>()
  const [pcQuiet, setPcQuiet] = useState(false)
  const takeOver = useRef(() => {})
  const [pairingCode, setPairingCode] = useState('')
  const [fallback, showFallback] = useState(false)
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
      if (signedOut) events.current.notify(sessionExpired)
      else if (device) events.current.notify(pcOffline)
      else if (devices) {
        // Another account signed in, or the PC was removed.
        events.current.resetContent()
        events.current.notify('Sign in with the account that owns this PC.')
        setProblem('expired')
      } else events.current.notify('No connection. Reconnecting…')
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
          events.current.notify('Cannot read this browser’s key. Enable site storage if this stays. Trying again…')
          retryLater()
          return
        }
        problem = keyProblem(error)
      }
      if (stopped) return
      if (!key || key.invite) events.current.resetContent()
      if (!key) {
        events.current.notify('')
        setPairingCode('')
        setConnectionError(problem)
        return
      }
      let pairs = !!key.invite
      const client = ref.current = new Client(
        pc,
        key,
        (r: Response) => {
          if (stopped) return
          if (r.id === 'verify') {
            events.current.notify('')
            setPairingCode(r.note ?? '')
          }
          if (r.id === 'quiet' || r.id === 'awake') setPcQuiet(r.id === 'quiet')
          if (r.id === 'ready') {
            rejected = 0
            takeUntil = 0
            setProblem(undefined)
            showFallback(false)
            setPairingCode('')
            setConnectionError('')
            setReady(true)
            events.current.notify('')
            // The first `ready` after an invitation: the new key is stored.
            if (pairs) {
              pairs = false
              void keepStorage()
              offerInstall()
            }
          }
          events.current.receive(r)
        },
        (message, recovery: Recovery) => {
          if (stopped) return
          if (client.readyMs >= STABLE_MS) tries = 0
          rejected = !client.readyMs && message === pcReconnected ? rejected + 1 : 0
          setPcQuiet(false)
          setProblem(recovery === 'expired' || recovery === 'inUse' ? recovery : undefined)
          setPairingCode('')
          setReady(false)
          events.current.disconnected(recovery)
          if (recovery === 'stop') {
            events.current.notify('')
            setConnectionError(message)
            return
          }
          events.current.notify(rejected >= REJECTIONS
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
      events.current.notify('')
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
  return { ready, connectionError, problem, pcQuiet, takeOver, pairingCode, fallback, showFallback }
}

export function usePaneWatch(
  ref: RefObject<Client | null>, ready: boolean, endpoint: ReturnType<typeof paneTarget>, readLive: boolean | 'pending',
  revision: RefObject<number>, watching: RefObject<'chat' | 'live' | undefined>, notify: Events['notify'],
) {
  useEffect(() => {
    if (!ready) return
    let cancelled = false
    const requestedView = revision.current
    watching.current = readLive ? 'live' : 'chat'
    const client = ref.current
    // Chat initially uses a live subscription until its first history is available.
    const watch = { op: 'watch' as const, ...endpoint, text: watching.current,
      ...(readLive !== true && endpoint.paneId ? { forms: true as const } : {}) }
    async function subscribe() {
      const r = await client?.request(watch)
      if (cancelled || !r?.error || requestedView !== revision.current || client !== ref.current) return
      // Without a subscription the view would stay frozen on old content.
      if (r.error === noAnswer) return void subscribe()
      notify(r.error)
    }
    void subscribe()
    return () => { cancelled = true }
  }, [ready, readLive, endpoint.workspaceId, endpoint.paneId, endpoint.generation])
}
