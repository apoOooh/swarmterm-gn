import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { check } from './check.mjs'
import { startWorker } from './runtime.mjs'

/* global BOOT_VERSION -- set by build.mjs */

// The anonymous stdin pipe is also the lifetime signal. Losing the supervisor
// must close the gateway and the host connection, even during startup.
const lifetime = new AbortController()
const chunks = []
// 64 panes and every CLI and account, each with its complete environment.
const limit = 8 * 1024 * 1024
let size = 0, launched = false, dir, startup, note = ''
// A worker whose event loop hangs falls silent, and the supervisor replaces it.
const heartbeat = setInterval(() => process.stdout.write('alive\n'), 5000)
function report(state) {
  // The supervisor's second line: how many saved sessions it left out and why.
  try { if (dir) writeFileSync(join(dir, 'remote-boot.status'), state + note) } catch { /* diagnostic only */ }
}
async function stop(reason) {
  if (lifetime.signal.aborted) return
  lifetime.abort()
  clearInterval(heartbeat)
  let drained
  try { drained = await startup?.close() } catch { /* fail closed */ }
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
  size += chunk.length
  if (launched || size > limit) return stop('invalid')
  chunks.push(chunk)
  if (!chunk.includes(10)) return
  launched = true
  try {
    const bytes = Buffer.concat(chunks)
    const { device, dataDir, hostDir, version, mcp, panes, launches, home, ...rest } = JSON.parse(bytes.toString())
    for (const part of [bytes, ...chunks.splice(0)]) part.fill(0)
    if (rest.check) {
      if (version !== BOOT_VERSION) return stop('invalid')
      check({ hostDir, home, launches }).then(found =>
        process.stdout.write('check ' + JSON.stringify(found) + '\n', () => process.exit(0)), () => process.exit(1))
      return
    }
    dir = dataDir
    if (rest.note) note = '\n' + rest.note
    // A half-finished update must not pair this worker with another app.
    if (version !== BOOT_VERSION) return stop('version mismatch, reinstall Swarmterm')
    report('starting')
    startup = startWorker({ device, hostDir, mcp, panes, launches, home }, report, stop, lifetime.signal)
  } catch { stop('invalid') }
})
