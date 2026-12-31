import { createServer, STATUS_CODES } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { WebSocketServer } from 'ws'
import { createPush, KINDS, pushSignal, pushTable } from './push.mjs'

export const random = () => randomBytes(32).toString('hex')
const hash = (value) => createHash('sha256').update(value).digest('hex')
const valid = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
// Control frames of peers that support heartbeats. Handshake values are hex
// and sealed frames are base64, so neither can equal one of these.
const PING = '{"kind":"ping"}'
const PONG = '{"kind":"pong"}'
export const PULSE_MS = 5000
// A phone can have one large frame queued ahead of the ping on a slow link.
const SILENT_MS = { desktop: 18000, browser: 30000 }
// A phone that lost its network counts as showing the page until its silence is
// noticed. A notification kept back for it is still sent if it goes within this time.
const HELD_MS = SILENT_MS.browser + PULSE_MS * 2
const FRAMES_PER_SECOND = { desktop: 120, browser: 35 }

// Phones that do not know a code treat it as an ordinary disconnect.
export const CLOSE = { peer: 4001, offline: 4004, inUse: 4005, replaced: 4006, expired: 4007, slow: 4008 }

const REPLACED = ['same_tab', 'taken_over']
const role = (ws) => (ws.desktop ? 'desktop' : 'browser')
const short = (id) => id?.slice(0, 8)
const number = (value) => (Number.isSafeInteger(value) && value >= 0 && value < 1e10 ? value : undefined)

// A phone describes its previous connection after it is back. Copy only
// numbers, flags and known words into the log, whatever it sent.
const TRIGGERS = ['socket', 'silent', 'handshake', 'frame', 'foreground', 'network']
function closedReport(text) {
  const { code, trigger, visible, online, quiet_ms, ready_s, attempts } = JSON.parse(text)
  return {
    code: number(code), trigger: TRIGGERS.includes(trigger) ? trigger : 'other',
    visible: visible === true, online: online === true,
    quiet_ms: number(quiet_ms), ready_s: number(ready_s), attempts: number(attempts),
  }
}

/**
 * For events anyone on the internet can cause. Logs the first of a kind, then
 * at most one per minute with the number left out, so that a scanner cannot
 * push the useful lines out of the log.
 */
export function sparse(log) {
  const kinds = new Map()
  return (event) => {
    const kind = [event.event, event.role, event.status, event.reason].join()
    const last = kinds.get(kind)
    if (last && Date.now() - last.at < 60000) return void last.skipped++
    kinds.set(kind, { at: Date.now(), skipped: 0 })
    log(last?.skipped ? { ...event, skipped: last.skipped } : event)
  }
}

/**
 * `renew` extends a session on use: a live phone connection or an action.
 * `log` receives one flat object per event: never content, tokens or addresses.
 * `pushKey` is the file of the VAPID key and `pushRequest` replaces `fetch` in tests.
 */
export function gateway({
  origin, filename, authenticate, idleExpired, oidc, logout, onSuperseded, renew = () => {}, log = () => {}, pushKey, pushRequest,
}) {
  const db = new DatabaseSync(filename)
  db.exec(
    'CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, owner TEXT NOT NULL, token TEXT NOT NULL, seen INTEGER NOT NULL)',
  )
  const forgetPush = pushTable(db)
  // Remote control matters more than notifications. Run without them if the key cannot be used.
  let push
  try {
    push = createPush({ db, origin, keyFile: pushKey, log, request: pushRequest })
  } catch (error) {
    log({ event: 'push_disabled', code: error.code })
  }
  const devices = new Map(),
    pending = new Map(),
    browsers = new Set()
  onSuperseded?.(user => {
    for (const ws of browsers) if (ws.user === user) shut(ws, 'superseded', CLOSE.expired)
  })
  const lookup = (id) => db.prepare('SELECT * FROM devices WHERE id=?').get(id)
  function subscribed(id) {
    return !!db.prepare("SELECT 1 FROM push JOIN push_policy USING(endpoint,device) WHERE device=? AND kind='account' AND json_array_length(policy,'$.events')>0 LIMIT 1").get(id)
  }
  function updateConsent(id) {
    const pc = devices.get(id)
    if (!pc || !push) return
    const enabled = subscribed(id)
    if (enabled !== pc.accounts) {
      pc.accounts = enabled
      send(pc, { kind: 'accountAlerts', enabled })
    }
  }
  const logStranger = sparse(log)
  const send = (ws, frame) => ws.send(JSON.stringify(frame))
  const age = (since) => (since ? Math.round((Date.now() - since) / 1000) : undefined)
  function detach(ws, code = CLOSE.peer) {
    const peer = ws.peer
    if (!peer) return
    ws.peer = peer.peer = null
    if (!peer.desktop) return shut(peer, 'peer_left', code)
    send(peer, { kind: 'left' })
    // Otherwise the next phone is about to show the page.
    if (!REPLACED.includes(ws.reason)) release(peer)
  }
  function drop(ws, reason) {
    ws.reason ??= reason
    ws.done = true
    detach(ws)
    ws.terminate()
  }
  // Tell a phone why it was closed, but never wait for a dead one.
  function shut(ws, reason, code) {
    ws.reason ??= reason
    ws.done = true
    detach(ws)
    ws.close(code)
    setTimeout(() => ws.terminate(), 2000).unref()
  }
  const expired = (ws) => !ws.desktop && ws.user.expires <= Date.now()
  const api = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    const respond = (code, body = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    try {
      if (req.url === '/health') return respond(200)
      if (req.url.startsWith('/auth/')) return await oidc(req, res)
      const user = authenticate(req)
      if (!user) {
        if (req.method === 'GET' && req.url === '/api/devices' && idleExpired?.(req))
          res.setHeader('X-Swarmterm-Session', 'idle')
        return respond(401)
      }
      if (req.method === 'GET' && req.url === '/api/devices') {
        return respond(
          200,
          db
            .prepare('SELECT id,seen FROM devices WHERE owner=?')
            .all(user.owner)
            .map((d) => ({ ...d, online: devices.has(d.id) })),
        )
      }
      if (req.method === 'GET' && req.url === '/api/push' && push) return respond(200, { key: push.publicKey, alerts: 1 })
      if (
        req.method !== 'POST' ||
        req.headers.origin !== origin ||
        req.headers['content-type'] !== 'application/json'
      )
        return respond(403)
      if (req.url === '/api/logout') {
        user.expires = 0
        logout?.(req, user)
        for (const ws of browsers) if (ws.user === user) shut(ws, 'logout', CLOSE.expired)
        res.setHeader('Set-Cookie', '__Host-remote=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0')
        return respond(200)
      }
      const pushAction = push && req.url.match(/^\/api\/push\/(subscribe|unsubscribe|status|test)$/)?.[1]
      let body = ''
      for await (const chunk of req) {
        body += chunk
        // A policy can include sixteen opaque account handles, on top of
        // the 1,024-character endpoint and browser keys.
        if (body.length > (pushAction === 'subscribe' ? 4096 : pushAction ? 2048 : 1024)) return respond(413)
      }
      const fields = JSON.parse(body)
      if (body.length > 2048 && !fields.policy) return respond(413)
      const { id } = fields
      // Signing out removes a browser's subscription for every PC at once.
      const everyPc = pushAction === 'unsubscribe' && id === undefined
      if (!valid(id) && !everyPc) return respond(400)
      if (user.expires <= Date.now()) return respond(401)
      if (pushAction) {
        if (!everyPc && lookup(id)?.owner !== user.owner) return respond(404)
        if (pushAction !== 'status') renew(user)
        // A replaced or gone endpoint may remove the final subscription on
        // other PCs. Recheck all affected PCs, including the previous owner.
        const affected = pushAction !== 'status' && typeof fields.endpoint === 'string'
          ? db.prepare("SELECT device FROM push WHERE endpoint=? AND kind='account'").all(fields.endpoint).map(row => row.device)
          : []
        const result = await push.act(pushAction, user, id, fields)
        if (pushAction !== 'status') {
          if (id) affected.push(id)
          for (const device of new Set(affected)) updateConsent(device)
        }
        return respond(...result)
      }
      // An open page asks for the PC list by itself. Only an action is a use.
      renew(user)
      if (req.url === '/api/enroll') {
        const p = pending.get(id)
        if (!p || p.expires < Date.now() || lookup(p.id)) return respond(404)
        if (db.prepare('SELECT count(*) AS total FROM devices WHERE owner=?').get(user.owner).total >= 20)
          return respond(409)
        pending.delete(id)
        db.prepare('INSERT INTO devices VALUES(?,?,?,?)').run(p.id, user.owner, p.hash, Date.now())
        return respond(200, { device: p.id })
      }
      if (req.url === '/api/revoke' && lookup(id)?.owner === user.owner) {
        db.prepare('DELETE FROM devices WHERE id=?').run(id)
        forgetPush(id)
        if (devices.has(id)) drop(devices.get(id), 'revoked')
        return respond(200)
      }
      respond(404)
    } catch {
      if (!res.headersSent) respond(400)
      else res.end()
    }
  })
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false })
  api.on('upgrade', (req, socket, head) => {
    const reject = (status) => {
      logStranger({ event: 'upgrade_rejected', role: req.url === '/ws/desktop' ? 'desktop' : 'browser', status })
      socket.on('error', () => socket.destroy())
      socket.end(
        `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      )
      // Flush the status, then release the socket without waiting for the peer's FIN.
      socket.destroySoon()
    }
    const desktop = req.url === '/ws/desktop'
    if (!desktop && req.url !== '/ws/browser') return reject(404)
    const allowed = desktop ? ['https://tauri.localhost', 'http://tauri.localhost'] : [origin]
    if (!allowed.includes(req.headers.origin)) return reject(403)
    const user = authenticate(req)
    if (!desktop && (!user || user.expires <= Date.now())) return reject(401)
    if (sockets.clients.size >= 256) return reject(503)
    sockets.handleUpgrade(req, socket, head, (ws) => {
      ws.desktop = desktop
      ws.user = user
      ws.conn = randomBytes(4).toString('hex')
      ws.opened = ws.heard = Date.now()
      ws.received = ws.sent = 0
      ws.on('error', () => drop(ws, 'socket_error'))
      // Part of a large frame is a sign of life too. On a slow connection the
      // answer to a ping has to wait until the whole frame is through.
      socket.on('data', () => (ws.heard = Date.now()))
      if (!desktop) browsers.add(ws)
      const timeout = setTimeout(() => drop(ws, 'handshake_timeout'), 8000)
      ws.on('close', (code) => {
        clearTimeout(timeout)
        const buffered = ws.bufferedAmount
        detach(ws)
        browsers.delete(ws)
        if (devices.get(ws.id) === ws) {
          devices.delete(ws.id)
          db.prepare('UPDATE devices SET seen=? WHERE id=?').run(Date.now(), ws.id)
        }
        const record = ws.id ? log : logStranger
        record({
          event: 'ws_close', conn: ws.conn, role: role(ws), device: short(ws.id), reason: ws.reason ?? 'socket', code,
          age_s: age(ws.opened), frames_in: ws.received, frames_out: ws.sent, buffered,
          heard_ms: Date.now() - ws.heard, session_left_s: user && Math.max(0, Math.round((user.expires - Date.now()) / 1000)),
        })
      })
      let next = Date.now() + 1000,
        frames = 0
      ws.on('message', (bytes, binary) => {
        if (ws.done) return
        try {
          ws.received++
          if (Date.now() > next) {
            next = Date.now() + 1000
            frames = 0
          }
          if (binary) return drop(ws, 'bad_frame')
          if (++frames > FRAMES_PER_SECOND[role(ws)]) return drop(ws, 'rate')
          if (expired(ws)) return shut(ws, 'session_expired', CLOSE.expired)
          if (!ws.id) return hello(ws, bytes, timeout)
          const text = bytes.toString()
          if (text === PING) return pong(ws)
          if (desktop) return fromDesktop(ws, text)
          if (text.startsWith('{"kind":"closed"') && ws.beats && !ws.reported) {
            ws.reported = true
            return log({ event: 'phone_closed', conn: ws.conn, device: short(ws.id), ...closedReport(text) })
          }
          // Other control frames are for a newer gateway. The PC would drop the phone over one.
          if (ws.beats && text.startsWith('{')) {
            const { kind, visible, recipients } = JSON.parse(text)
            if (kind === 'visible') {
              const previous = ws.recipients
              ws.away = visible === false
              ws.recipients = Array.isArray(recipients) && recipients.length <= KINDS.length && recipients.every(valid)
                ? recipients : undefined
              if (ws.peer && (ws.away || (ws.recipients && previous?.join() !== ws.recipients.join()))) release(ws.peer)
            }
            return
          }
          if (!ws.peer) return
          if (ws.peer.bufferedAmount > 2097152) return shut(ws, 'pc_buffer', CLOSE.slow)
          forward(ws.peer, text)
        } catch {
          drop(ws, 'bad_frame')
        }
      })
    })
  })
  // Wrap untrusted peer frames so they can never impersonate gateway events.
  function forward(ws, value) {
    ws.sent++
    send(ws, { kind: 'data', value })
  }
  // The PC answers heartbeats from its own code. Report how long it has been
  // silent, since its socket can outlive a hung window.
  function pong(ws) {
    const answered = ws.peer?.answered
    send(ws, { kind: 'pong', quiet: answered && Date.now() - answered })
  }
  function fromDesktop(ws, text) {
    if (text === PONG) return void (ws.answered = Date.now())
    // Sealed frames are base64. Ignore control frames of a newer PC.
    if (text.startsWith('{')) return control(ws, JSON.parse(text))
    // The PC sends one handshake value per join, in order. Anything it sent
    // before the latest one belongs to an earlier phone.
    if (valid(text) && ws.owed) ws.owed--
    else if (ws.owed) return
    const { peer } = ws
    // The phone may have left while this frame was on its way.
    if (ws.owed || !peer) return
    if (expired(peer)) return shut(peer, 'session_expired', CLOSE.expired)
    if (peer.bufferedAmount > 2097152) return shut(peer, 'phone_buffer', CLOSE.slow)
    forward(peer, text)
  }
  function control(ws, frame) {
    const { kind, type, wait } = frame
    if (wait !== undefined && !valid(wait)) return
    const notice = type !== 'admin' && valid(frame.notice) ? frame.notice : undefined
    const key = wait ? type + ':' + wait : notice ?? type
    if (!KINDS.includes(type) || !push) return
    // Answered meanwhile, so leaving the page must not notify any more.
    if (kind === 'settled') ws.held.delete(key)
    if (kind !== 'notify') return
    const signal = pushSignal(frame)
    if (signal && !(wait && ws.held.has(key))) void notify(ws, key, signal, Date.now())
  }
  /** The phone went away, or has identified its own subscriptions. */
  function release(ws) {
    const held = ws.held
    ws.held = new Map()
    for (const [key, { signal, at, pending }] of held)
      if (Date.now() - at < (signal.wait ? (signal.type === 'waiting' ? 3600000 : 300000) : HELD_MS))
        void notify(ws, key, signal, at, pending)
  }
  /** Never throws: a locked or damaged database must not cost the PC its connection. */
  async function notify(ws, key, signal, at, pending) {
    try {
      const owner = lookup(ws.id)?.owner
      const visible = ws.peer && !ws.peer.away ? ws.peer : undefined
      const gone = owner && await push.notify(ws.id, owner, signal, visible, pending, remaining => {
        if (ws.held.size >= 128 && !ws.held.has(key)) ws.held.delete(ws.held.keys().next().value)
        ws.held.set(key, { signal, at, pending: remaining })
      })
      if (gone) for (const id of devices.keys()) updateConsent(id)
    } catch {
      log({ event: 'push_failed', device: short(ws.id) })
    }
  }
  function hello(ws, bytes, timeout) {
    if (bytes.length > 1024) return drop(ws, 'bad_frame')
    const { id, token, enroll, tab, take, beats, paired } = JSON.parse(bytes.toString())
    if (!valid(id)) return drop(ws, 'bad_frame')
    const record = lookup(id)
    if (ws.desktop) {
      if (!valid(token)) return drop(ws, 'bad_frame')
      if (!record) {
        if (!valid(enroll) || pending.size >= 256) {
          ws.reason = 'unknown_device'
          ws.done = true
          send(ws, { kind: 'revoked' })
          return ws.close(4003)
        }
        if (!pending.has(enroll)) pending.set(enroll, { id, hash: hash(token), expires: Date.now() + 180000 })
        ws.reason = 'not_enrolled'
        ws.done = true
        send(ws, { kind: 'pending' })
        return ws.close(4002)
      }
      if (hash(token) !== record.token) return drop(ws, 'bad_token')
      if (devices.has(id)) drop(devices.get(id), 'replaced')
      ws.owed = 0
      // Kinds not sent because a phone shows the page, with the time.
      ws.held = new Map()
      devices.set(id, ws)
      // The phone was revoked on the PC, maybe while the PC was offline.
      if (paired === false) forgetPush(id)
      ws.accounts = !!push && subscribed(id)
      send(ws, { kind: 'online', beats: true, ...(push && { push: true, alerts: 1 }), ...(ws.accounts && { accounts: true }) })
      log({ event: 'desktop_online', conn: ws.conn, device: short(id) })
    } else if (!join(ws, id, record, { tab, take, beats })) return
    ws.id = id
    clearTimeout(timeout)
  }
  function join(ws, id, record, { tab, take, beats }) {
    const pc = devices.get(id)
    const holder = pc?.peer
    function refuse(reason, code) {
      ws.reason = reason
      log({
        event: 'join_refused', conn: ws.conn, device: short(id), reason,
        holder_age_s: age(holder?.opened), holder_heard_ms: holder && Date.now() - holder.heard,
      })
      ws.done = true
      ws.close(code)
    }
    if (record?.owner !== ws.user.owner) return refuse('owner', CLOSE.offline)
    if (!pc) return refuse('offline', CLOSE.offline)
    const same = !!holder && valid(tab) && holder.tab === tab
    // Only a phone that knows the separate code can offer to take over.
    if (holder && !same && take !== true) return refuse('in_use', beats ? CLOSE.inUse : CLOSE.offline)
    if (holder) shut(holder, same ? 'same_tab' : 'taken_over', CLOSE.replaced)
    ws.tab = tab
    ws.beats = beats === true
    pc.peer = ws
    ws.peer = pc
    pc.owed++
    renew(ws.user)
    send(pc, { kind: 'joined' })
    send(ws, ws.beats ? { kind: 'joined', beats: true, ...(push && { push: true, alerts: 1 }) } : { kind: 'joined' })
    log({
      event: 'phone_joined', conn: ws.conn, device: short(id), pc_conn: pc.conn,
      replaced: holder ? (same ? 'same_tab' : 'taken_over') : undefined,
    })
    return true
  }
  let beat = Date.now()
  const pulse = setInterval(() => {
    const now = Date.now()
    // After a pause of this process every peer looks silent. Ask first.
    const paused = now - beat > PULSE_MS * 3
    beat = now
    for (const [key, p] of pending) if (p.expires < now) pending.delete(key)
    for (const ws of sockets.clients) {
      if (ws.done) continue
      if (paused) ws.heard = now
      if (expired(ws)) shut(ws, 'session_expired', CLOSE.expired)
      else if (now - ws.heard > SILENT_MS[role(ws)]) drop(ws, 'silent')
      else {
        if (ws.peer && !ws.desktop) renew(ws.user)
        ws.ping()
        // Older desktops ignore this frame.
        if (ws.desktop && ws.id) ws.send(PING)
      }
    }
  }, PULSE_MS)
  api.on('close', () => {
    clearInterval(pulse)
    sockets.close(() => db.close())
  })
  /** Let every peer reconnect at once instead of waiting for a timeout. */
  api.restart = () => {
    for (const ws of sockets.clients) {
      ws.reason ??= 'restart'
      ws.close(1012)
    }
  }
  return api
}
