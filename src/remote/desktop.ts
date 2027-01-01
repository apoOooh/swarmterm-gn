import { version as desktopVersion } from '../../package.json'
import { settingsReply, cancelReview } from './settings-review'
import { adminReply, adminView, clearAdmin, remindPhone } from './admin'
import { remoteSecret } from '@/tauri/remote'
import { writeClipboard } from '@/tauri/clipboard'
import { openUrl } from '@/tauri/opener'
import { create } from 'zustand'
import { bootPulse } from '@/tauri/remote-boot'
import { resyncBoot } from './boot-snapshot'
import { channel, importSecret, MessageTooLarge, random, valid, type Channel } from './channel'
import { clearQuestionForms } from './questions'
import { clearPeerCatalogs, noticeFor, execute, type Cursor } from './api'
import { hidden, later, sleep } from './clock'
import { deliveryError, deliveryOutcome } from './delivery-error'
import { isInput, logRefusal } from './input-log'
import { createLanes, RUN_LIMIT_MS, type Outcome, type Refusal, type Timing } from './lanes'
import { opName, remoteLog } from './log'
import { reason } from './reason'
import { MAX_NOTICE_CHECK, type NoticeCheck, type Request, type Response } from './protocol'
import { setupNumber } from './setup'

import { pairedTaskAccess, resetTaskAccess, validAccess, type TaskAccess } from './task-access'

const origin = 'https://swarmterm.rudelbruder.de'
type Device = { id: string; token: string; secret?: string; tasks?: TaskAccess }
export async function changeTaskAccess(tasks: TaskAccess) {
  const d = device
  if (!d?.secret || savingTasks || !validAccess(tasks)) return
  savingTasks = true
  patch({ savingTasks: true })
  resetTaskAccess()
  restartConnection('user')
  try {
    await save({ ...d, tasks })
    if (device !== d) return
    d.tasks = tasks
    resetTaskAccess(tasks)
    patch({ taskAccess: tasks })
  } catch {
    if (device === d) resetTaskAccess(d.tasks)
    throw Error('Could not save task permissions.')
  } finally {
    savingTasks = false
    patch({ savingTasks: false })
  }
}
let savingTasks = false
let device: Device | undefined
let enrollment: string | undefined
let setupSecret: string | undefined
const enrollmentLifetime = 180000
const registrationCheckTimeout = 10000
const pairingLifetime = 120000
// The phone's user is away from the PC, so a short outage must stay short.
const retryLimit = 15000
const connectTimeout = 15000
// On a returning network an attempt this old most likely began without one.
const staleConnect = 3000
// A gateway that announces heartbeats sends one every five seconds.
const checkInterval = 5000
const silenceLimit = 12000
const replyLimit = 5000
const slowRequest = 2000
const requestHistory = 5000
// A read that never returned may work again later. Ask rarely, and never
// leave more than a few of them behind.
const stuckRetry = 30000
const stuckReads = 3
// The same pause as the worker before sign-in takes (ASK_AGAIN, remote_boot.rs).
const refusedRetry = 15 * 60000
const refusals = {
  superseded: 'A newer search replaced this one.',
  busy: 'The PC is busy. Wait a moment.',
  timeout: 'The PC took too long. Check the pane before retrying.',
}
/** An input that never started proves that nothing was sent. */
const refusal = (op: string, refused: Refusal) =>
  (refused !== 'busy' || !isInput(op) ? '' : op === 'menu.key' ? 'No key sent. ' : 'Not sent. ') + refusals[refused]
let enrollmentUntil = 0
let signInAttempt = 0
let enrollmentTimer: ReturnType<typeof setTimeout> | undefined
type PairingMode = 'setup' | 'pair'
let pairing: { secret: string; expires: number; mode: PairingMode; joined: boolean } | undefined
let pairingTimer: ReturnType<typeof setTimeout> | undefined
let socket: WebSocket | undefined
let retry = 1000
let retryNow: (() => void) | undefined
let probe: (() => void) | undefined
let pushSocket: WebSocket | undefined
type PushKind = NoticeCheck['kind']
export type AlertDetail = { event: string; account?: string; from?: number; to?: number }
type Alert = { type: PushKind; wait: string; notice?: string } & Partial<AlertDetail>
let advancedSocket: WebSocket | undefined
let accountSocket: WebSocket | undefined
let catalog: ((rows: NonNullable<Response['launch']>) => Promise<Response['alertAccounts']>) | undefined
let replayBlockers: (() => void) | undefined
export function registerAlertCatalog(read: NonNullable<typeof catalog>, replay: () => void) {
  catalog = read
  replayBlockers = replay
}
export function replayAccount(slot: string) {
  const alert = waits.get('account:' + slot)
  // A replay of an unresolved hard limit is not a new threshold crossing.
  if (alert) tellGateway('notify', { ...alert, from: undefined, to: undefined })
}
export function alertPairing() {
  return device?.secret && !state.getState().paused ? device.secret : undefined
}
const waits = new Map<string, Alert>()
const settled = new Map<string, PushKind>()
let noticesRevision = 0
let epoch = 0
let peer = 0
// An accepted fixed pick belongs to the pairing on this PC. Transient
// socket and peer changes preserve it, explicit access changes revoke it.
let accessRevision = 0
let approve: (() => void) | undefined
const state = create(() => ({
  taskAccess: undefined as TaskAccess | undefined,
  savingTasks: false,
  status: 'Loading',
  enabled: false,
  removalFailed: false,
  paused: false,
  paired: false,
  pairingMode: undefined as PairingMode | undefined,
  code: '',
  signInNotice: '',
  checkingRegistration: false,
  connected: false,
  savingPair: false,
  pending: false,
  verification: '',
}))
export const useRemote = state
const patch = state.setState
let persisted = Promise.resolve('')
function save(d?: Device) {
  const value = d ? JSON.stringify(d) : ''
  persisted = persisted.catch(() => '').then(() => remoteSecret(value)).then(saved => {
    if (d) resyncBoot()
    return saved
  })
  return persisted
}
let startRetry = 5000
// Gateway connectivity can recover during desktop adoption. A paired
// phone must not start its watch or mutate panes until native acceptance.
let adoption: Promise<void> | undefined
export function deferPhoneAccess() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  adoption = promise
  return () => {
    if (adoption === promise) adoption = undefined
    resolve()
  }
}

export async function startRemote() {
  if (device || state.getState().removalFailed || removing) return
  const version = ++epoch
  let raw: string
  try {
    raw = await remoteSecret()
  } catch (error) {
    if (version !== epoch) return
    if (/\bpolicy\b/.test(String(error))) return patch({ status: 'Blocked by administrator' })
    // A busy disk or profile at sign-in must not switch remote control off
    // for the whole session.
    patch({ status: 'Credentials unavailable · retrying' })
    remoteLog('credential_read_failed')
    setTimeout(() => {
      if (version === epoch) void startRemote()
    }, startRetry)
    startRetry = Math.min(startRetry * 2, 300000)
    return
  }
  try {
    if (version !== epoch) return
    if (!raw) {
      patch({ status: 'Off' })
      return
    }
    const d = JSON.parse(raw)
    if (!valid(d.id) || !valid(d.token) || (d.secret !== undefined && !valid(d.secret))) throw Error()
    device = d
    const taskAccess = d.secret ? pairedTaskAccess(d.tasks) : undefined
    if (taskAccess) d.tasks = taskAccess
    resetTaskAccess(taskAccess)
    patch({ enabled: true, paired: !!d.secret, taskAccess })
    connect()
  } catch {
    if (version === epoch) patch({ status: 'Unavailable or blocked by administrator' })
  }
}
export async function enable() {
  if (device || state.getState().status !== 'Off') return
  device = { id: random(), token: random() }
  enrollment = random()
  setupSecret = random()
  enrollmentUntil = Date.now() + enrollmentLifetime
  patch({ enabled: true, code: enrollment.slice(0, 8), signInNotice: '', status: 'Register this PC' })
  enrollmentTimer = setTimeout(expireEnrollment, enrollmentLifetime)
  connect()
}

// Materialize private links only for the QR renderer. State, clipboard and
// enrollment frames never receive either transient pairing secret.
export function setupQr() {
  if (!enrollment || !setupSecret || Date.now() >= enrollmentUntil) return ''
  return origin + '/#setup=' + enrollment + '.' + setupSecret
}

export function pairQr() {
  if (!device || pairing?.mode !== 'pair' || state.getState().pending || Date.now() >= pairing.expires) return ''
  return origin + '/#pair=' + device.id + '.' + pairing.secret
}

function endEnrollment() {
  clearTimeout(enrollmentTimer)
  enrollment = undefined
  signInAttempt++
}

function expireEnrollment() {
  if (!enrollment) return
  // Registration may have succeeded since the last pending response. Retire
  // the link first, then let the gateway check just the device ID and token.
  // Keep the scanned secret in memory only until this bounded check ends.
  endEnrollment()
  patch({ code: '', checkingRegistration: true, status: 'Checking registration…', signInNotice: 'Sign-in link expired.' })
  enrollmentTimer = setTimeout(registrationFailed, registrationCheckTimeout)
  restartConnection('registration')
}

function registrationFailed() {
  if (!state.getState().checkingRegistration) return
  void disable()
  patch({ signInNotice: 'Sign-in link expired. Enable remote control again for a new link.' })
}

// The browser removes the fragment on redirect. Both actions must start
// with the original enrollment link, never just the visible comparison code.
async function signIn(action: 'open' | 'copy') {
  if (!device || !enrollment || !valid(enrollment)) return
  if (Date.now() >= enrollmentUntil) return expireEnrollment()
  const current = enrollment
  const attempt = ++signInAttempt
  const link = origin + '/#enroll=' + current
  patch({ signInNotice: '' })
  let notice = ''
  try {
    if (action === 'copy') {
      await writeClipboard(link)
      notice = 'Sign-in link copied.'
    } else await openUrl(link)
  } catch {
    // Native errors can contain the complete private URL.
    notice = action === 'copy'
      ? 'Could not copy the sign-in link. Try again or use Sign in to Rudelbruder.'
      : 'Could not open the browser. Use Copy sign-in link instead.'
  }
  if (current !== enrollment || attempt !== signInAttempt) return
  if (Date.now() >= enrollmentUntil) return expireEnrollment()
  patch({ signInNotice: notice })
}

export const login = () => signIn('open')
export const copyLogin = () => signIn('copy')

function clearPairing() {
  if (!pairing) return
  clearTimeout(pairingTimer)
  pairing = undefined
  patch({ pairingMode: undefined })
}

function resetPeer(joining = false) {
  cancelReview()
  clearAdmin()
  clearPeerCatalogs({ keepSavedChats: !!device?.secret && !state.getState().paused })
  peer++
  approve = undefined
  if (!joining) clearPairing()
  patch({ connected: false, pending: false, verification: '' })
}
export function disconnect() {
  if (enrollment || state.getState().checkingRegistration) return void disable()
  patch({ paused: true, status: 'Paused until resumed or restarted' })
  restartConnection('user')
}
export function resume() {
  if (!state.getState().paused) return
  patch({ paused: false })
  connect()
}
function restartConnection(reason: string, details: Parameters<typeof remoteLog>[1] = {}, pause = 0) {
  if (reason === 'user') accessRevision++
  if (socket) remoteLog('restart', { reason, buffered: socket.bufferedAmount, hidden: hidden(), ...details })
  epoch++
  resetPeer()
  socket?.close()
  socket = undefined
  if (!device) return
  if (!pause) return connect()
  const version = epoch
  retryNow = () => { if (version === epoch) connect() }
  later(retryNow, pause)
}
/** The gateway does not know this PC. Usually its owner removed it there. But a
 * gateway started with the wrong database says the same, and where Remote
 * before sign-in is set up, this pairing can be the only way to the PC. */
async function refused(version: number) {
  const only = device?.secret && !enrollment && await bootPulse().catch(() => false)
  if (version !== epoch) return
  if (!only) return void disable()
  restartConnection('refused', {}, refusedRetry)
  patch({ status: 'Not accepted by the gateway · trying again every 15 minutes' })
}
let removing: Promise<void> | undefined
export function disable() {
  if (removing) return removing
  waits.clear()
  settled.clear()
  resetTaskAccess()
  patch({ taskAccess: undefined })
  device = undefined
  setupSecret = undefined
  endEnrollment()
  restartConnection('user')
  patch({
    status: 'Removing credentials…', removalFailed: false, enabled: false, paused: false, paired: false, savingPair: false,
    code: '', signInNotice: '', checkingRegistration: false,
  })
  removing = removeCredentials()
  return removing
}

async function removeCredentials() {
  try {
    await save()
    patch({ status: 'Off' })
  } catch {
    patch({
      removalFailed: true,
      status: 'Credentials may remain on disk. Retry removal before restarting and revoke this PC on the website.',
    })
  } finally {
    removing = undefined
  }
}
export async function revoke() {
  if (!device) return
  waits.clear()
  settled.clear()
  if (enrollment || state.getState().checkingRegistration) return disable()
  const unpaired = { id: device.id, token: device.token }
  resetTaskAccess()
  patch({ taskAccess: undefined })
  device = unpaired
  patch({ paired: false, savingPair: false })
  restartConnection('user')
  try {
    await save(unpaired)
  } catch {
    if (device === unpaired) await disable()
  }
}
function armPairing(secret: string, mode: PairingMode) {
  clearTimeout(pairingTimer)
  const attempt = { secret, expires: Date.now() + pairingLifetime, mode, joined: false }
  pairing = attempt
  pairingTimer = setTimeout(() => {
    if (pairing === attempt) restartConnection('pairing_expired')
  }, pairingLifetime)
  patch({ pairingMode: mode })
}
export function pair() {
  const { savingPair, pending, checkingRegistration, paused } = state.getState()
  if (!device || device.secret || enrollment || checkingRegistration || paused) return
  if (pending || savingPair || pairing?.mode === 'pair') return
  // The explicit fallback replaces a scanned setup link. Drop any in-flight
  // handshake before advertising a new code to a different phone.
  if (pairing?.joined) restartConnection('user')
  armPairing(random(), 'pair')
}
export function confirmPhone(verification: string) {
  if (verification && verification === state.getState().verification) approve?.()
}

/** The network is back. Reconnect now, or check that the old socket survived. */
export function wakeRemote() {
  retry = 1000
  if (retryNow) retryNow()
  else probe?.()
}
if (typeof window !== 'undefined') window.addEventListener('online', wakeRemote)

/**
 * A conversation can ask again. Keep one random token per outstanding wait,
 * including across gateway reconnects, separate from the chat link.
 * Returns false when it cannot send. Paired PCs replay pending waits
 * on reconnect. The gateway limits the rate and stays silent
 * while a phone shows the page.
 */
export function notifyPhone(kind: PushKind, tid = '', detail?: AlertDetail, pane = tid) {
  if (!device?.secret) return false
  const key = kind + ':' + tid
  let alert = waits.get(key)
  if (!alert) {
    alert = { type: kind, wait: random(), ...detail }
    if ((kind === 'waiting' || kind === 'account') && pane) {
      try { alert.notice = noticeFor(pane) } catch { /* Pane is retiring. */ }
    }
    waits.set(key, alert)
    noticesRevision++
  }
  if (!tellGateway('notify', alert)) return false
  remoteLog('notify', { type: kind })
  return true
}
/** Cancel a deferred alert for this conversation or an outstanding admin request. */
export function settlePhone(kind: PushKind, tid = '') {
  const key = kind + ':' + tid
  const alert = waits.get(key)
  if (!alert) return
  waits.delete(key)
  // Only an explicit transition proves settlement. Leave unknown tokens
  // alone after a restart or eviction, even if the pane is absent.
  if (settled.size >= 1024) settled.delete(settled.keys().next().value!)
  settled.set(alert.wait, kind)
  noticesRevision++
  tellGateway('settled', alert)
}

function tellGateway(kind: 'notify' | 'settled', alert: Alert) {
  if (!device?.secret || !socket || socket !== pushSocket || socket.readyState !== 1) return false
  if (alert.type === 'account' && accountSocket !== socket) return false
  socket.send(JSON.stringify({ kind, ...alert }))
  return true
}

function noticeReply(q: Request): Response {
  const { id, checks } = q
  if (q.op !== 'notices.check' || !checks || !device?.secret || checks.pc !== device.id ||
      !Object.keys(q).every(key => ['op', 'id', 'checks'].includes(key)) ||
      !Object.keys(checks).every(key => ['pc', 'kind', 'waits'].includes(key)) ||
      (checks.kind !== 'waiting' && checks.kind !== 'admin' && checks.kind !== 'account') ||
      !Array.isArray(checks.waits) || !checks.waits.length || checks.waits.length > MAX_NOTICE_CHECK ||
      !checks.waits.every(valid) || new Set(checks.waits).size !== checks.waits.length)
    return { id, error: 'Invalid notification check.' }
  const { pc, kind, waits } = checks
  return { id, settled: { pc, kind, waits: waits.filter(wait => settled.get(wait) === kind) } }
}

function connect() {
  if (!device || state.getState().paused) return
  const d = device
  const access = accessRevision
  const version = ++epoch
  const ws = new WebSocket('wss://swarmterm.rudelbruder.de/ws/desktop')
  let handshake: typeof pairing
  socket = ws
  retryNow = undefined
  const started = Date.now()
  let over = false
  let heard: number | undefined
  let beats = false
  let probed: number | undefined
  probe = () => {
    if (version !== epoch) return
    if (heard === undefined) {
      // Registration has its own deadline and must not lose its only check.
      if (enrollment || state.getState().checkingRegistration || Date.now() - started < staleConnect) return
      lost('stale_connect')
      retryNow?.()
      return
    }
    if (!beats || probed || ws.readyState !== 1) return
    probed = Date.now()
    ws.send('{"kind":"ping"}')
  }
  // The browser can keep a dead socket open for minutes after sleep or a
  // network change. An older gateway sends no heartbeat and is not judged.
  let stopWatchdog = later(check, checkInterval)
  function check() {
    if (over || version !== epoch) return
    stopWatchdog = later(check, checkInterval)
    const now = Date.now()
    if (heard === undefined) {
      if (now - started >= connectTimeout) lost('connect_timeout')
    } else if (probed !== undefined) {
      if (now - probed >= replyLimit) lost('silent')
    } else if (now - heard > silenceLimit) probe?.()
  }
  if (!enrollment && !state.getState().checkingRegistration) patch({ status: 'Connecting…' })
  ws.onopen = () => {
    if (version !== epoch) return
    if (enrollment && Date.now() >= enrollmentUntil) return expireEnrollment()
    ws.send(JSON.stringify({ id: d.id, token: d.token, enroll: enrollment, paired: !!d.secret }))
  }
  function lost(reason: string, code?: number) {
    stopWatchdog()
    lanes.reset()
    handshake = undefined
    if (over || version !== epoch) return
    over = true
    const again = enrollment ? 2000 : retry * (0.8 + Math.random() * 0.4)
    if (!enrollment) remoteLog('closed', {
      reason, code, age_s: Math.round((Date.now() - started) / 1000),
      quiet_ms: heard && Date.now() - heard, retry_ms: Math.round(again), hidden: hidden(),
    })
    resetPeer()
    if (ws.readyState < 2) ws.close()
    if (state.getState().checkingRegistration) return registrationFailed()
    if (enrollment && Date.now() >= enrollmentUntil) {
      expireEnrollment()
      return
    }
    if (!enrollment) patch({ status: 'Offline · retrying' })
    const reconnect = () => {
      cancel()
      if (version === epoch) connect()
    }
    const cancel = later(reconnect, again)
    retryNow = reconnect
    retry = Math.min(retry * 2, retryLimit)
  }
  ws.onclose = (e) => lost('socket', e?.code)
  let nonce = '',
    link: Channel | undefined,
    authenticated = false
  let queue = Promise.resolve(),
    pending = 0
  const lanes = createLanes()
  const active = (session: number) =>
    version === epoch && access === accessRevision && session === peer && socket === ws && ws.readyState === 1 && !over
  const restart = (reason: string) => restartConnection(reason, lanes.active())
  let sending: Promise<unknown> = Promise.resolve()
  // Wait for a slow uplink. Only a socket that takes nothing for 20 seconds,
  // or a channel that can no longer encrypt, ends the connection.
  async function transmit(session: number, message: Response) {
    let least = ws.bufferedAmount
    let progress = Date.now()
    while (active(session) && ws.bufferedAmount > 1048576) {
      if (ws.bufferedAmount < least) {
        least = ws.bufferedAmount
        progress = Date.now()
      }
      if (Date.now() - progress >= 20000) return restart('slow_client')
      await sleep(100)
    }
    if (!active(session) || !link) return
    let frame: string
    try {
      frame = await link.seal(message)
    } catch (error) {
      if (error instanceof MessageTooLarge) throw error
      if (active(session)) restart('encrypt')
      return
    }
    if (active(session)) ws.send(frame)
  }
  const send = (session: number, message: Response) => {
    const sent = sending.then(() => transmit(session, message))
    sending = sent.catch(() => undefined)
    return sent
  }
  async function reply(session: number, response: Response) {
    await send(session, response).catch(() => {
      remoteLog('reply_too_large')
      return send(session, { id: response.id, error: 'Too large to show. Check your PC.' })
    })
  }
  let requests = new Set<string>()
  let subscription = 0
  function watch(session: number, q: Request) {
    clearQuestionForms()
    const revision = ++subscription
    const watching = () => active(session) && revision === subscription
    let cursor: Cursor = {}
    const live = q.text === 'live'
    let previous = '',
      previousContent = '',
      nextRead = 0,
      unfinished = 0
    // A read that never returns must not stop the inventory as well.
    let reading: { since: number } | undefined
    // One bad read or oversized update must not end the session either. The
    // next round tries again. Log the start of each kind of trouble once.
    const failing = { inventory: false, content: false }
    function failed(part: keyof typeof failing) {
      if (part === 'content') delete cursor.version
      if (!failing[part]) remoteLog('watch_failed', { part })
      failing[part] = true
    }
    async function publish(target: string, generation: string | undefined, data: Response, wanted = watching) {
      const content = JSON.stringify(data)
      if (content === previousContent || !wanted()) return
      await send(session, { ...data, generation, target, event: live ? 'pane.output.changed' : 'thread.updated' })
      previousContent = content
    }
    async function read(target: string, generation?: string) {
      const mine = reading = { since: Date.now() }
      nextRead = mine.since + (live ? 0 : 3000)
      unfinished++
      // An abandoned read can still return. Its result is out of date by then.
      const wanted = () => watching() && reading === mine
      try {
        const data = await execute({ workspaceId: q.workspaceId, paneId: q.paneId, generation: q.generation, id: 'content', op: live ? 'pane.read' : 'thread.get' }, wanted, cursor)
          .catch(() => undefined) // The target may have changed during the read. Keep inventory polling.
        if (data && (data.error || data.page || data.output !== undefined)) await publish(target, generation, data, wanted)
        failing.content = false
      } catch {
        failed('content')
      } finally {
        unfinished--
        if (reading === mine) reading = undefined
      }
    }
    async function tick() {
      if (!watching()) return
      try {
        const inventory = await execute({ id: 'inventory', op: 'workspace.list' }, watching, undefined, q)
        const admin = adminView()
        if (admin?.request) inventory.adminWait = waits.get('admin:')?.wait
        if (advancedSocket === ws && catalog && inventory.launch) {
          const accounts = await catalog(inventory.launch).catch(() => undefined)
          // Never displace a workspace with optional settings data.
          if (accounts && new TextEncoder().encode(JSON.stringify([inventory, accounts])).length < 724000)
            inventory.alertAccounts = accounts
        }
        const serialized = JSON.stringify([inventory, admin, noticesRevision])
        if (serialized !== previous && watching()) {
          await send(session, { ...inventory, desktopVersion, splitResumeAvailable: true, resumeCatalogAvailable: true, admin, noticesRevision, tasksAvailable: true, settingsAvailable: true, taskControlAvailable: true, event: 'workspace.changed' })
          previous = serialized
        }
        const w = inventory.workspaces?.find((x) => x.id === q.workspaceId)
        const pane = w?.panes.find((x) => x.id === q.paneId)
        if (watching() && w && pane && pane.generation === q.generation && (live ? !w.saved : pane.history)) {
          const target = w.id + '/' + pane.id
          if (!reading) {
            if (Date.now() >= nextRead && unfinished < stuckReads) void read(target, pane.generation)
          } else if (Date.now() - reading.since > RUN_LIMIT_MS) {
            reading = undefined
            // The late read may still write to its cursor.
            cursor = {}
            nextRead = Date.now() + stuckRetry
            remoteLog('watch_stuck', { unfinished })
            await publish(target, pane.generation, { id: 'content', error: 'The PC cannot read this pane right now. Check it there.' })
          }
        }
        failing.inventory = false
      } catch {
        failed('inventory')
      }
      if (watching()) later(() => void tick(), 1000)
    }
    void tick()
  }
  async function receive(session: number, frame: string, provisional: boolean) {
    if (!active(session)) return
    if (!link) {
      const secret = d.secret ?? handshake?.secret
      if (!d.secret && (!handshake || handshake !== pairing || handshake.expires <= Date.now())) throw Error()
      if (!secret || !valid(frame) || !valid(nonce)) throw Error()
      const next = await channel(await importSecret(secret), nonce, frame, true)
      if (active(session)) link = next
      return
    }
    const q = await link.open<Request & { replacement?: string }>(frame)
    if (!active(session)) return
    if (!authenticated) {
      if (q.id !== 'hello' || approve) throw Error()
      if (!d.secret) {
        const p = handshake
        if (!p || p !== pairing || p.expires <= Date.now()) throw Error()
        const replacement = q.replacement
        if (!valid(replacement) || replacement === p.secret) throw Error()
        const verification = p.mode === 'setup' ? await setupNumber(replacement) : replacement.slice(0, 8)
        if (!active(session) || p !== pairing || p.expires <= Date.now()) return
        approve = () => {
          if (!active(session) || p !== pairing || p.expires <= Date.now()) return
          approve = undefined
          handshake = undefined
          clearPairing()
          patch({ savingPair: true, pending: false, verification: '' })
          // The phone stores the replacement only after receiving "paired".
          // Keep the key private to this attempt until its reply is sent.
          const tasks = pairedTaskAccess()
          void save({ id: d.id, token: d.token, secret: replacement, tasks })
            .then(async () => {
              if (device !== d) return
              if (active(session)) await send(session, { id: 'paired' })
              if (device !== d) return
              if (!active(session)) {
                await save(d)
                return
              }
              d.secret = replacement
              d.tasks = tasks
              resetTaskAccess(tasks)
              patch({ taskAccess: tasks })
              authenticated = true
              patch({ paired: true, connected: true })
            })
            .catch(() => device === d ? disable() : undefined)
            .finally(() => {
              if (device === d) patch({ savingPair: false })
            })
        }
        patch({ pending: true, verification })
        return
      }
      if (adoption) await adoption
      if (!active(session)) return
      authenticated = true
      patch({ connected: true })
      remoteLog('ready')
      return send(session, { id: 'ready' })
    }
    // Never replay a command sent before the ready handshake.
    if (provisional) throw Error()
    if (!q || typeof q.id !== 'string' || q.id.length > 80 || frame.length > 160000 || requests.has(q.id)) throw Error()
    // The channel's counters already reject a replayed frame. Remembering
    // the latest IDs only catches a phone that repeats itself.
    if (requests.size >= requestHistory) requests.delete(requests.values().next().value!)
    requests.add(q.id)
    if (q.op === 'notices.check' || q.checks !== undefined) return void reply(session, noticeReply(q))
    if (q.op === 'watch') {
      if ((q.forms !== undefined && q.forms !== true) || q.formToken !== undefined || q.answer !== undefined)
        return void reply(session, { id: q.id, error: 'Invalid watch request.' })
      if (q.account !== undefined || q.accountRevision !== undefined || q.branch !== undefined || q.before !== undefined || q.detail !== undefined || q.recentId !== undefined || q.resumeQuery !== undefined)
        return void reply(session, { id: q.id, error: 'Invalid watch request.' })
      watch(session, q)
      return void reply(session, { id: q.id })
    }
    if (q.op === 'settings.get' || q.op === 'settings.request' || q.op === 'settings.cancel') {
      const owner = device
      if (!owner?.secret || savingTasks) return void reply(session, { id:q.id, error:'Reconnect to the desktop.' })
      return void reply(session, settingsReply(q, owner, () => active(session) && owner === device && !savingTasks, changeTaskAccess))
    }
    if (q.op === 'admin.answer' || q.op === 'admin.deny' || q.op === 'admin.end')
      return void adminReply(q, () => active(session)).then(answer => reply(session, answer))
    const lane = q.op === 'tasks.control' && ['list','summary','detail','command','tail','status','history'].includes(q.taskControl?.kind ?? '') ? 'tasks.get' : q.op
    const view = subscription
    const question = q.op === 'question.open' || q.op === 'question.submit'
    lanes.run(lane, permitted => {
      const live = () => permitted() && active(session) && (!question || view === subscription)
      if (q.op !== 'account.switch') return execute(q, live)
      return execute(q, live, undefined, undefined, () =>
        permitted() && access === accessRevision && device === d && !!d.secret && !state.getState().paused)
    }, (outcome, timing) => void reply(session, answer(q, outcome, timing)))
  }
  function answer(q: Request, outcome: Outcome<Response>, { waited, ran }: Timing): Response {
    if (waited + ran >= slowRequest || 'refused' in outcome) remoteLog('slow_request', {
      op: opName(q.op), waited_ms: waited, ran_ms: ran, result: 'refused' in outcome ? outcome.refused : 'done',
    })
    if ('value' in outcome) {
      const result = outcome.value
      if (!isInput(q.op) || result.delivery) return result
      return { ...result, delivery: result.waitingForInput ? 'unsent' : result.error ? 'unknown' : 'sent' }
    }
    const refused = 'refused' in outcome ? outcome.refused : undefined
    const error = 'error' in outcome ? outcome.error : undefined
    logRefusal(q, error, refused)
    const message = refused ? refusal(q.op, refused) : reason(error)
    if (!isInput(q.op)) return { id: q.id, error: message ?? 'Action unavailable. Refresh and check the pane on your PC.' }
    const delivery = refused === 'timeout' ? 'unknown' : message ? 'unsent' : deliveryOutcome(error)
    return { id: q.id, error: message ?? deliveryError(error), delivery }
  }
  ws.onmessage = (e) => {
    if (version !== epoch || socket !== ws || ws.readyState !== 1) return
    heard = Date.now()
    probed = undefined
    try {
      const msg = JSON.parse(e.data)
      if (msg.kind === 'ping') {
        ws.send('{"kind":"pong"}')
      } else if (msg.kind === 'revoked') {
        // Revoke immediately, even while checking for pre-login access.
        accessRevision++
        if (state.getState().checkingRegistration) return registrationFailed()
        void refused(version)
        return
      }
      if (msg.kind === 'online') {
        retry = 1000
        beats = msg.beats === true
        // An older gateway would pass the frame on to the phone, which drops the connection.
        const newConnection = pushSocket !== ws
        pushSocket = msg.push === true ? ws : undefined
        advancedSocket = msg.alerts === 1 ? pushSocket : undefined
        accountSocket = msg.accounts === true ? advancedSocket : undefined
        remoteLog('online', { beats, connect_ms: Date.now() - started })
        // A request may have come in while the gateway was away, or its
        // notification went into a socket that was already dead.
        if (pushSocket && newConnection) {
          void remindPhone()
          for (const alert of waits.values()) if (alert.type === 'waiting') tellGateway('notify', alert)
          replayBlockers?.()
        }
        if (enrollment || state.getState().checkingRegistration) {
          endEnrollment()
          if (setupSecret) armPairing(setupSecret, 'setup')
          setupSecret = undefined
          void save(d).catch(() => device === d ? disable() : undefined)
        }
        patch({ status: 'Online', code: '', signInNotice: '', checkingRegistration: false })
      } else if (msg.kind === 'accountAlerts' && advancedSocket === ws) {
        accountSocket = msg.enabled === true ? ws : undefined
        if (!accountSocket) for (const [key, alert] of waits) if (alert.type === 'account') waits.delete(key)
      } else if (msg.kind === 'left' || msg.kind === 'joined') {
        if (msg.kind === 'joined' && handshake) return restart('pairing_replaced')
        resetPeer(msg.kind === 'joined')
        handshake = msg.kind === 'joined' ? pairing : undefined
        if (handshake) handshake.joined = true
        link = undefined
        authenticated = false
        requests = new Set()
        lanes.reset()
        remoteLog(msg.kind)
        if (msg.kind === 'joined') {
          nonce = random()
          ws.send(nonce)
          const session = peer
          later(() => {
            if (active(session) && !authenticated) restart('auth_timeout')
          }, 60000)
        }
      } else if (msg.kind === 'data') {
        const session = peer
        // Only decryption happens here. Requests have their own limits.
        if (++pending > 64) {
          restart('queue_overflow')
          return
        }
        const provisional = !!adoption
        queue = queue
          .then(() => receive(session, msg.value, provisional))
          .catch(() => {
            if (active(session)) restart(authenticated ? 'bad_request' : 'handshake')
          })
          .finally(() => {
            pending--
          })
      }
    } catch {
      restart('bad_frame')
    }
  }
}
