// A rehearsal for the time before sign-in, run by the supervisor's check mode
// in the very place of the worker. No pairing, no gateway session: only
// whether the gateway answers and whether each CLI runs in a real console of
// a throwaway terminal host.
import { randomUUID } from 'node:crypto'
import { openHost } from './host.mjs'
import { desktopSocket, production } from './link.mjs'

const wait = (promise, ms) => {
  let timer
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(reject, ms, Error('Too slow')) })])
    .finally(() => clearTimeout(timer))
}

// /health is loopback-only. Verify the same upgrade as the worker, without
// sending a device token or taking over the signed-in desktop connection.
export async function probeGateway(origin, timeout = 15000) {
  try {
    const socket = desktopSocket(origin, timeout)
    return await new Promise(resolve => {
      const finish = ok => {
        clearTimeout(timer)
        resolve(ok)
        if (socket.readyState < socket.CLOSING) socket.terminate()
      }
      // Absolute deadline even when the proxy trickles response headers.
      const timer = setTimeout(() => finish(false), timeout)
      socket.once('open', () => finish(true))
      socket.on('error', () => finish(false))
      socket.once('close', () => finish(false))
    })
  } catch {
    return false
  }
}

/** `launches`: profiles in priority order, as resolved for new sessions. */
export async function check({ hostDir, home, launches }, { open = openHost, origin = production, limit = 30000 } = {}) {
  const gateway = probeGateway(origin)
  const output = new Map(), exits = new Map()
  const ended = id => exits.get(id) ?? exits.set(id, Promise.withResolvers()).get(id)
  let host
  try {
    host = await open({ hostDir, mcp: false,
      onData: (id, _, bytes) => output.set(id, (output.get(id) ?? '') + bytes.toString('latin1')),
      onExit: (id, _, code) => ended(id).resolve(code),
      onDisconnect: () => { for (const id of exits.keys()) ended(id).reject(Error('Host lost')) } })
  } catch {
    return { gateway: await gateway, host: false, clis: [] }
  }
  // One console per agent at a time. Stop at the first successful
  // profile for each agent and stay within the original time budget.
  const deadline = performance.now() + limit
  async function tryAgent(agent) {
    for (const [index, launch] of launches.entries()) {
      if (launch.agentId !== agent) continue
      const left = deadline - performance.now()
      if (left <= 0) break
      const terminalId = randomUUID()
      const { promise } = ended(terminalId)
      promise.catch(() => {})
      try {
        const started = host.ensure({ ...launch, terminalId, args: ['--version'], cwd: home, cols: 100, rows: 35 })
        const code = await wait(started.then(() => promise), left)
        if (code === 0 && /\d+\.\d+\.\d+/.test(output.get(terminalId) ?? '')) return index
      } catch { /* a different profile may still work */ }
    }
  }
  const agents = new Set(launches.map(l => l.agentId))
  const clis = (await Promise.all([...agents].map(tryAgent))).filter(Number.isInteger)
  await host.close()
  return { gateway: await gateway, host: true, clis }
}
