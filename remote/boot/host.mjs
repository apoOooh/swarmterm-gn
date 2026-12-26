// Client of swarmterm-host protocol v1. The caller must own the boot
// lease before hello: the host supports only one active renderer.
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { connectPipe } from './host-pipe.mjs'
import { reservePort } from './mcp-port.mjs'

const fail = () => { throw new Error('Invalid terminal host') }
const digest = value => createHash('sha256').update(value).digest('hex')
const maximum = 16 * 1024 * 1024

export function pipeName(sid, dir) {
  let hash = 0xcbf29ce484222325n
  for (const byte of Buffer.from(dir.toLowerCase()))
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n)
  return '\\\\.\\pipe\\swarmterm-host-' + sid + '-' + hash.toString(16).padStart(16, '0')
}

// The supervisor staged and verified the executable in `dir`.
async function endpoint(dir, exe) {
  const who = execFileSync(join(process.env.SystemRoot, 'System32/whoami.exe'), ['/user', '/fo', 'csv', '/nh'],
    { encoding: 'utf8', windowsHide: true })
  const sid = who.match(/"(S-\d+(?:-\d+)+)"\s*$/)?.[1]
  if (!sid) fail()
  const name = pipeName(sid, dir)
  const read = async () => {
    const body = await readFile(join(dir, 'host-endpoint.json'), 'utf8').catch(e => {
      if (e.code !== 'ENOENT') throw e
    })
    if (!body) return
    const e = JSON.parse(body)
    if (e.version !== 1 || !Array.isArray(e.proto) || !e.proto.includes(1) ||
        e.pipe !== name || !Number.isSafeInteger(e.pid) || e.pid < 1 || e.pid > 0xffffffff ||
        typeof e.token !== 'string' || !/^[0-9a-f]{64}$/.test(e.token)) fail()
    return e
  }
  // Old discovery files can outlive a reboot and even their PID can
  // be reused. Let the host's first-instance lock settle ownership.
  const child = spawn(exe, ['--data-dir', dir], { windowsHide: true, detached: true, stdio: 'ignore' })
  let failed = false
  child.once('error', () => { failed = true })
  child.unref()
  for (let i = 0; i < 100; ++i) {
    if (failed || (child.exitCode !== null && child.exitCode !== 3)) fail()
    const ep = await read()
    if (ep && (child.exitCode === 3 || ep.pid === child.pid)) return ep
    await sleep(100)
  }
  fail()
}

export function session(child, { onData, onExit, onDisconnect }) {
  const pending = new Map()
  let probe
  let seq = 0, closed = false, enabled = false
  function close(unexpected = false) {
    if (closed) return
    closed = true
    clearInterval(probe)
    child.stdin.destroy()
    child.kill()
    for (const p of pending.values()) p.reject(new Error('Host disconnected'))
    pending.clear()
    if (unexpected && enabled) onDisconnect()
  }
  const lost = () => close(true)
  for (const stream of [child, child.stdout, child.stdin]) stream.on('error', lost)
  child.once('close', lost)
  child.stdout.once('end', lost)

  function deliver(kind, data) {
    if (kind === 2) {
      const t = 1 + data[0], s = t + 1 + data[t]
      if (!data[0] || !data[t] || s > data.length) fail()
      onData(data.toString('utf8', 1, t), data.toString('utf8', t + 1, s), data.subarray(s))
      return
    }
    const m = JSON.parse(data.toString())
    if (m.v !== 1) fail()
    if (m.event === 'exit') onExit(m.terminalId, m.spawnId, m.exitCode)
    if (m.event) return
    const p = pending.get(m.id)
    if (!p) fail()
    // The attach response and its replay may arrive in the same chunk.
    // Configure the parser synchronously, before the next binary frame.
    if (m.ok === true) p.beforeReplay?.(m)
    pending.delete(m.id)
    if (m.ok === true) p.resolve(m)
    else p.reject(Object.assign(new Error('Terminal request refused'), { refused: true }))
  }

  let buf = Buffer.alloc(5), offset = 0, kind = 0
  child.stdout.on('data', chunk => {
    try {
      while (chunk.length && !closed) {
        const n = chunk.copy(buf, offset)
        offset += n
        chunk = chunk.subarray(n)
        if (offset !== buf.length) break
        if (!kind) {
          kind = buf[0]
          const length = buf.readUInt32LE(1)
          if (![1, 2].includes(kind) || !length || length > maximum) fail()
          buf = Buffer.allocUnsafe(length)
        } else {
          deliver(kind, buf)
          buf = Buffer.alloc(5)
          kind = 0
        }
        offset = 0
      }
    } catch { lost() }
  })

  async function send(op, fields = {}, beforeReplay) {
    if (closed || pending.size >= 64) fail()
    const id = ++seq
    const bytes = Buffer.from(JSON.stringify({ v: 1, id, op, ...fields }))
    if (bytes.length > maximum || child.stdin.writableLength > maximum) fail()
    const head = Buffer.alloc(5)
    head[0] = 1
    head.writeUInt32LE(bytes.length, 1)
    // A cold Windows boot can spend several seconds loading PowerShell and
    // verifying the server process. Keep the normal I/O deadline separate.
    const timer = setTimeout(lost, op === 'hello' ? 45000 : 15000)
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, beforeReplay })
        child.stdin.write(Buffer.concat([head, bytes]))
      })
    } finally { clearTimeout(timer) }
  }
  function enable() {
    if (closed || enabled) return
    enabled = true
    // A frozen host can keep the pipe open indefinitely. Pending calls
    // already have deadlines. Otherwise check the same authenticated pipe
    // without injecting input or replaying an unacknowledged request.
    probe = setInterval(() => {
      if (!pending.size) void send('list').catch(lost)
    }, 10000)
  }
  return { send, close, enable }
}

// Rust supplies the complete environment of a desktop pane (pty.rs). Only the
// values that exist once this worker runs are added. A profile on a drive
// that is not mounted yet is retried, never replaced by the default one.
export async function paneEnvironment({ env = {}, profile }, own) {
  if (profile && (!isAbsolute(profile) || !(await stat(profile)).isDirectory())) fail()
  const names = Object.keys(own).map(k => k.toUpperCase())
  const kept = Object.entries(env).filter(([k]) => !names.includes(k.toUpperCase()))
  return { ...Object.fromEntries(kept), ...own }
}

// Who a surviving pane belongs to, next to its terminal id: agent, folder
// and account. Not the session id or the command line. /clear and /resume
// change the session of a running pane, and the saved list follows it, while
// the host keeps what the pane was created with.
export function launchIdentity({ agentId, cwd, profile = null, meta = {} }) {
  // `fresh` only says that the phone started the pane. After a sign-in the
  // desktop saves the same pane without it, and it must stay the same pane.
  const { fresh: _, ...launch } = meta
  return digest(JSON.stringify([agentId, cwd, profile, launch]))
}

export async function openHost(options) {
  const dir = options.hostDir
  if (!isAbsolute(dir)) fail()
  const exe = join(dir, 'swarmterm-host.exe')
  const ep = await endpoint(dir, exe)
  const link = session(connectPipe(ep, exe), options)
  const { send } = link
  const allowed = new Map()
  let uncertain = false, mcp
  try {
    const hello = await send('hello', { token: ep.token, proto: [1] })
    if (hello.pid !== ep.pid || hello.proto !== 1 ||
        !['attach', 'write-checked', 'binary-data'].every(c => hello.capabilities.includes(c))) fail()
    link.enable()
    // Hooks and MCP clients keep the address they were started with. Hold it
    // for the desktop, which reads the port from the host and binds it again.
    if (options.mcp) mcp = await reservePort(hello.appState?.mcpPort)
    if (mcp) await send('set_app_state', { state: { mcpPort: mcp.port } })
  } catch (e) {
    link.close()
    await mcp?.close()
    throw e
  }
  return {
    drained: () => !uncertain,
    /** Sessions an earlier worker started itself. Only the host knows them. */
    async fresh() {
      return (await send('list')).terminals.filter(t => t.meta?.fresh)
    },
    /** Attach a running session and never replace it. */
    async attach({ terminalId, spawnId }) {
      const reply = await send('attach', { terminalId }, facts => {
        if (!spawnId || facts.spawnId !== spawnId) fail()
        options.onAttach?.(terminalId, spawnId, facts.cols, facts.rows)
      })
      if (reply.spawnId !== spawnId) fail()
      allowed.set(terminalId, spawnId)
      return { spawnId }
    },
    async ensure(pane, active = () => true) {
      const { terminalId, shell, args, cwd, cols, rows, agentId, meta = {} } = pane
      const bootIdentity = launchIdentity(pane)
      const old = (await send('list')).terminals.find(t => t.terminalId === terminalId)
      if (!active()) fail()
      if (old && (old.meta?.bootIdentity !== bootIdentity || old.cwd !== cwd)) fail()
      // A user drive may mount after sign-in. Keep the original identity
      // and retry it, never let the host fall back to another folder.
      if (!old && (!isAbsolute(cwd) || !(await stat(cwd)).isDirectory())) fail()
      const sessionToken = randomBytes(32).toString('hex')
      const { spawnId } = old ? await send('attach', { terminalId }, facts => {
        if (!facts.spawnId || facts.spawnId !== old.spawnId) fail()
        options.onAttach?.(terminalId, facts.spawnId, facts.cols, facts.rows)
      }) :
        await send('create', { terminalId, shell, args, cwd, cols, rows,
          env: await paneEnvironment(pane, { SWARMTERM_SESSION: sessionToken,
            ...(mcp ? { SWARMTERM_MCP_URL: 'http://127.0.0.1:' + mcp.port + '/mcp' } : {}) }),
          meta: { ...meta, agentId, bootIdentity, sessionToken } }).catch(error => {
          if (!error.refused) uncertain = true
          throw error
        })
      if (!spawnId || (old && old.spawnId !== spawnId)) fail()
      allowed.set(terminalId, spawnId)
      return { spawnId }
    },
    async write(terminalId, spawnId, data) {
      if (!spawnId || allowed.get(terminalId) !== spawnId) fail()
      await send('write_checked', { terminalId, spawnId, data })
    },
    async close() {
      link.close()
      await mcp?.close()
    },
  }
}
