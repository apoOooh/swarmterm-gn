import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startWorker } from './runtime.mjs'

// The anonymous stdin pipe is also the lifetime signal. Losing the supervisor
// must close the gateway and the host connection, even during startup.
const lifetime = new AbortController()
let bytes = Buffer.alloc(0), launched = false, dir, startup
function report(state) {
  try { if (dir) writeFileSync(join(dir, 'remote-boot.status'), state) } catch { /* diagnostic only */ }
}
async function stop(reason) {
  if (lifetime.signal.aborted) return
  lifetime.abort()
  let drained
  try { drained = await (await startup)?.close() } catch { /* fail closed */ }
  report(reason)
  if (reason === 'stopped') {
    if (!drained) process.exit(1)
    process.stdout.write('drained ' + JSON.stringify(drained) + '\n', error => process.exit(error ? 1 : 0))
    return
  }
  process.exit(reason === 'revoked' || reason === 'stopped' ? 0 : 1)
}
process.stdin.once('end', () => stop('stopped'))
process.stdin.once('error', () => stop('unavailable'))
process.stdin.on('data', chunk => {
  if (launched || bytes.length + chunk.length > 2097152) return stop('invalid')
  bytes = Buffer.concat([bytes, chunk])
  if (!bytes.includes(10)) return
  launched = true
  try {
    const { device, dataDir, hostExe, version, panes } = JSON.parse(bytes.toString())
    bytes.fill(0)
    dir = dataDir
    report('starting')
    startup = startWorker({ device, dataDir, hostExe, version, panes }, report, stop, lifetime.signal)
    startup.catch(() => stop('unavailable'))
  } catch { stop('invalid') }
})
