// Runs inside an existing Swarmterm task. Never requeue the job or replay
// tests after the test executable has started.
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export function disconnected(stderr) {
  return /^sccache: error: failed to execute compile\s*$/m.test(stderr) &&
    /^sccache: caused by: (?:Failed to send data to or receive data from server|Failed to read response header|Connection reset by peer|.*\(os error (?:10054|10061)\))\s*$/m.test(stderr) &&
    !/^\s*(?:Running (?:unittests|tests\/|tests\\)|Doc-tests |error\[E\d+\]|error: test failed|test result: FAILED)/m.test(stderr)
}

function execute(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, windowsHide: true, stdio: ['inherit', 'inherit', 'pipe'] })
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => {
      process.stderr.write(chunk)
      stderr = (stderr + chunk).slice(-65536)
    })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stderr }))
  })
}

export async function runWithCache(command, args, env = process.env, run = execute, wait = sleep) {
  const cached = { ...env, SCCACHE_IGNORE_SERVER_IO_ERROR: '1' }
  const first = await run(command, args, cached)
  if (!first.code || !disconnected(first.stderr)) return first.code ?? 1
  console.warn('sccache disconnected. Retrying this command with the cache in 3 seconds.')
  await wait(3000)
  const retry = await run(command, args, cached)
  if (!retry.code || !disconnected(retry.stderr)) return retry.code ?? 1
  console.warn('sccache is still disconnected. Compiling this command without the cache.')
  return (await run(command, args, { ...cached, RUSTC_WRAPPER: '' })).code ?? 1
}

if (import.meta.main) {
  const [tool, ...args] = process.argv.slice(2)
  if (tool === 'tauri') args.unshift(join(import.meta.dirname, '../node_modules/@tauri-apps/cli/tauri.js'))
  else if (tool !== 'cargo') throw Error('Expected cargo or tauri')
  process.exitCode = await runWithCache(tool === 'cargo' ? 'cargo' : process.execPath, args)
}
