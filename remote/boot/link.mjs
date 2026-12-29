// Paired device only. Session zero has neither a renderer nor a pairing UI.
// The caller owns the profile lease and must close before desktop takeover.
import { WebSocket } from '../gateway/boot-ws.mjs'
import { channel, importSecret, random, valid } from '../../src/remote/channel.ts'


export const production = 'https://swarmterm.rudelbruder.de'

function validateOrigin(origin) {
  if (origin !== production && !/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(origin)) throw Error('Invalid gateway')
}

export function desktopSocket(origin, handshakeTimeout = 15000) {
  validateOrigin(origin)
  const endpoint = new URL('/ws/desktop', origin.replace(/^http/, 'ws'))
  return new WebSocket(endpoint, {
    origin: 'http://tauri.localhost', handshakeTimeout, maxPayload: 1048576,
    perMessageDeflate: false,
  })
}

export function startLink({ device, execute, watch, onStatus = () => {}, onRevoked = () => {}, origin = production }) {
  validateOrigin(origin)
  const { id, token, secret } = device
  if (![id, token, secret].every(valid)) throw Error('Remote requires a paired phone')
  let stopped = false, retry = 1000, reconnect, socket, executing = false

  function close() {
    stopped = true
    clearTimeout(reconnect)
    socket?.terminate()
  }
  function connect() {
    if (stopped) return
    const ws = socket = desktopSocket(origin)
    let online = false, last = performance.now(), peer, pending = 0
    const active = () => !stopped && ws.readyState === WebSocket.OPEN && ws === socket
    const drop = () => ws.terminate()
    function clearPeer() {
      clearTimeout(peer?.timeout)
      clearTimeout(peer?.poll)
      peer = undefined
    }
    const heartbeat = setInterval(() => {
      if (performance.now() - last > 15000) drop()
      else if (active() && online) ws.send('{"kind":"ping"}')
    }, 5000)
    ws.on('error', drop)
    ws.once('close', () => {
      clearInterval(heartbeat)
      clearPeer()
      if (stopped) return
      reconnect = setTimeout(connect, retry)
      retry = Math.min(15000, retry * 2)
      onStatus('offline')
    })
    ws.once('open', () => {
      if (active()) ws.send(JSON.stringify({ id, token }))
    })
    function joined() {
      clearPeer()
      const p = peer = { timeout: setTimeout(drop, 60000) }
      const current = () => active() && peer === p
      const nonce = random()
      ws.send(nonce)
      let link, ready = false, revision = 0
      const seen = new Set()
      let incoming = Promise.resolve(), outgoing = Promise.resolve()
      // Serialize sealing as well as writes so channel counters stay ordered.
      function send(frame, validWatch = current) {
        if (!current()) return
        if (++pending > 64) return drop()
        outgoing = outgoing.then(async () => {
          if (!validWatch()) return
          if (ws.bufferedAmount > 2097152) return drop()
          const value = await link.seal(frame)
          if (current()) ws.send(value)
        }).catch(() => { if (current()) drop() }).finally(() => pending--)
      }
      function subscribe(q) {
        clearTimeout(p.poll)
        const rev = ++revision
        const watching = () => current() && revision === rev
        let previous = []
        function tick() {
          if (!watching()) return
          try {
            const frames = watch(q, watching)
            const values = frames.map(frame => JSON.stringify(frame))
            frames.forEach((frame, i) => {
              if (values[i] !== previous[i]) send(frame, watching)
            })
            previous = values
            p.poll = setTimeout(tick, 1000)
          } catch {
            send({ id: q.id, error: 'Watch unavailable.' })
            return false
          }
          return true
        }
        if (tick()) send({ id: q.id })
      }
      async function receive(value) {
        if (!current()) return
        if (!link) {
          link = await channel(await importSecret(secret), nonce, value, true)
          return
        }
        const q = await link.open(value)
        if (!current()) return
        if (!ready) {
          if (q?.id !== 'hello') return drop()
          clearTimeout(p.timeout)
          ready = true
          return send({ id: 'ready' })
        }
        if (typeof q?.id !== 'string' || !q.id || q.id.length > 80 || seen.has(q.id)) return drop()
        if (seen.size >= 5000) seen.delete(seen.values().next().value)
        seen.add(q.id)
        if (q.op === 'watch') return subscribe(q)
        if (executing) return send({ id: q.id, delivery: 'unsent', error: 'Not sent. Another request is in progress.' })
        executing = true
        // Never queue a delayed write across a disconnect.
        void (async () => {
          try {
            const reply = await execute(q, current)
            if (reply?.id !== q.id || (reply.error !== undefined && typeof reply.error !== 'string') ||
                Buffer.byteLength(JSON.stringify(reply)) > 730000) throw Error()
            send(reply)
          }
          catch { send({ id: q.id, error: 'Request failed. Check the pane before retrying.' }) }
          finally { executing = false }
        })()
      }
      p.receive = value => {
        if (typeof value !== 'string' || value.length > 160000 || ++pending > 64) return drop()
        incoming = incoming.then(() => receive(value)).catch(() => {
          if (current()) drop()
        }).finally(() => pending--)
      }
    }
    ws.on('message', data => {
      if (!active()) return
      try {
        const msg = JSON.parse(data.toString())
        last = performance.now()
        if (msg.kind === 'revoked') {
          close()
          return onRevoked()
        }
        if (msg.kind === 'online') {
          online = true
          retry = 1000
          return onStatus('online')
        }
        if (msg.kind === 'ping') return ws.send('{"kind":"pong"}')
        if (msg.kind === 'pong') return
        if (!online) return drop()
        if (msg.kind === 'joined') joined()
        else if (msg.kind === 'left') clearPeer()
        else if (msg.kind === 'data' && peer) peer.receive(msg.value)
        else drop()
      } catch { drop() }
    })
  }
  connect()
  return { close }
}
