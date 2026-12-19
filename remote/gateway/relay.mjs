import { createServer, STATUS_CODES } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { WebSocketServer } from 'ws'

export const random = () => randomBytes(32).toString('hex')
const hash = (value) => createHash('sha256').update(value).digest('hex')
const valid = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export function gateway({ origin, filename, authenticate, oidc }) {
  const db = new DatabaseSync(filename)
  db.exec(
    'CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, owner TEXT NOT NULL, token TEXT NOT NULL, seen INTEGER NOT NULL)',
  )
  const devices = new Map(),
    pending = new Map(),
    browsers = new Set()
  const lookup = (id) => db.prepare('SELECT * FROM devices WHERE id=?').get(id)
  const send = (ws, frame) => ws.send(JSON.stringify(frame))
  function detach(ws) {
    const peer = ws.peer
    if (!peer) return
    ws.peer = peer.peer = null
    if (peer.desktop) send(peer, { kind: 'left' })
    else peer.close(4001)
  }
  function drop(ws) {
    detach(ws)
    ws.terminate()
  }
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
      if (!user) return respond(401)
      if (req.method === 'GET' && req.url === '/api/devices') {
        return respond(
          200,
          db
            .prepare('SELECT id,seen FROM devices WHERE owner=?')
            .all(user.owner)
            .map((d) => ({ ...d, online: devices.has(d.id) })),
        )
      }
      if (
        req.method !== 'POST' ||
        req.headers.origin !== origin ||
        req.headers['content-type'] !== 'application/json'
      )
        return respond(403)
      if (req.url === '/api/logout') {
        user.expires = 0
        for (const ws of browsers) if (ws.user === user) drop(ws)
        res.setHeader('Set-Cookie', '__Host-remote=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0')
        return respond(200)
      }
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 1024) return respond(413)
      }
      const { id } = JSON.parse(body)
      if (!valid(id)) return respond(400)
      if (user.expires <= Date.now()) return respond(401)
      if (req.url === '/api/enroll') {
        const p = pending.get(id)
        if (
          !p ||
          p.expires < Date.now() ||
          lookup(p.id) ||
          db.prepare('SELECT count(*) AS total FROM devices WHERE owner=?').get(user.owner).total >= 20
        )
          return respond(404)
        pending.delete(id)
        db.prepare('INSERT INTO devices VALUES(?,?,?,?)').run(p.id, user.owner, p.hash, Date.now())
        return respond(200, { device: p.id })
      }
      if (req.url === '/api/revoke' && lookup(id)?.owner === user.owner) {
        db.prepare('DELETE FROM devices WHERE id=?').run(id)
        if (devices.has(id)) drop(devices.get(id))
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
      ws.alive = true
      ws.on('error', () => drop(ws))
      ws.on('pong', () => (ws.alive = true))
      if (!desktop) browsers.add(ws)
      const timeout = setTimeout(() => drop(ws), 8000)
      ws.on('close', () => {
        clearTimeout(timeout)
        detach(ws)
        browsers.delete(ws)
        if (devices.get(ws.id) === ws) {
          devices.delete(ws.id)
          db.prepare('UPDATE devices SET seen=? WHERE id=?').run(Date.now(), ws.id)
        }
      })
      let next = Date.now() + 1000,
        frames = 0
      ws.on('message', (bytes, binary) => {
        try {
          if (Date.now() > next) {
            next = Date.now() + 1000
            frames = 0
          }
          if (binary || ++frames > 35 || (!desktop && user.expires <= Date.now())) return drop(ws)
          if (!ws.id) {
            if (bytes.length > 1024) return drop(ws)
            const { id, token, enroll } = JSON.parse(bytes.toString())
            if (!valid(id)) return drop(ws)
            const record = lookup(id)
            if (desktop) {
              if (!valid(token)) return drop(ws)
              if (!record) {
                if (!valid(enroll) || pending.size >= 256) {
                  send(ws, { kind: 'revoked' })
                  return ws.close(4003)
                }
                if (!pending.has(enroll))
                  pending.set(enroll, { id, hash: hash(token), expires: Date.now() + 180000 })
                send(ws, { kind: 'pending' })
                return ws.close(4002)
              }
              if (hash(token) !== record.token) return drop(ws)
              if (devices.has(id)) drop(devices.get(id))
              devices.set(id, ws)
              send(ws, { kind: 'online' })
            } else {
              const pc = devices.get(id)
              if (!pc || record?.owner !== user.owner || pc.peer) return ws.close(4004)
              pc.peer = ws
              ws.peer = pc
              send(pc, { kind: 'joined' })
              send(ws, { kind: 'joined' })
            }
            ws.id = id
            clearTimeout(timeout)
            return
          }
          if (desktop && ws.peer && ws.peer.user.expires <= Date.now()) return drop(ws.peer)
          if (!ws.peer || ws.peer.bufferedAmount > 2097152) return drop(ws)
          // Wrap untrusted peer frames so they can never impersonate gateway events.
          send(ws.peer, { kind: 'data', value: bytes.toString() })
        } catch {
          drop(ws)
        }
      })
    })
  })
  const pulse = setInterval(() => {
    for (const [key, p] of pending) if (p.expires < Date.now()) pending.delete(key)
    for (const ws of sockets.clients) {
      if (!ws.alive || (!ws.desktop && ws.user.expires <= Date.now())) drop(ws)
      else {
        ws.alive = false
        ws.ping()
      }
    }
  }, 20000)
  api.on('close', () => {
    clearInterval(pulse)
    sockets.close(() => db.close())
  })
  return api
}
