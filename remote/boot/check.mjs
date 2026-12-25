// A rehearsal for the time before sign-in, run by the supervisor's check mode
// in the very place of the worker. No pairing, no gateway session: only
// whether the gateway answers and whether each CLI runs in a real console of
// a throwaway terminal host.
import { randomUUID } from 'node:crypto'
import { openHost } from './host.mjs'
import { production } from './link.mjs'

const wait = (promise, ms) => {
  let timer
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(reject, ms, Error('Too slow')) })])
    .finally(() => clearTimeout(timer))
}

/** `launches`: one per CLI, as the supervisor resolves it for a new session. */
export async function check({ hostDir, home, launches }, { open = openHost, origin = production, limit = 30000 } = {}) {
  const gateway = fetch(origin + '/health', { signal: AbortSignal.timeout(15000), redirect: 'error' })
    .then(r => r.ok, () => false)
  const output = new Map(), exits = new Map()
  const ended = id => exits.get(id) ?? exits.set(id, Promise.withResolvers()).get(id)
  let host
  try {
    host = await open({ hostDir, mcp: false,
      onData: (id, _, bytes) => output.set(id, (output.get(id) ?? '') + bytes.toString('latin1')),
      onExit: id => ended(id).resolve(),
      onDisconnect: () => { for (const id of exits.keys()) ended(id).reject(Error('Host lost')) } })
  } catch {
    return { gateway: await gateway, host: false, clis: [] }
  }
  const runs = launches.map(async launch => {
    const terminalId = randomUUID()
    const { promise } = ended(terminalId)
    promise.catch(() => {})
    await host.ensure({ ...launch, terminalId, args: ['--version'], cwd: home, cols: 100, rows: 35 })
    await wait(promise, limit)
    if (!/\d+\.\d+\.\d+/.test(output.get(terminalId) ?? '')) throw Error('No version')
    return launch.agentId
  })
  const clis = (await Promise.allSettled(runs)).filter(r => r.status === 'fulfilled').map(r => r.value)
  await host.close()
  return { gateway: await gateway, host: true, clis }
}
