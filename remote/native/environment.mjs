import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer as tcpServer } from 'node:net'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { createServer } from 'vite'
import { seedCatalog } from './catalog.mjs'
import { seedClaude } from './claude.mjs'
import { denyExternal } from './relay.mjs'
import { enrollmentIsolation } from './enrollment.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const identifier = 'com.apooooh.swarmterm.gn.remotenative'
const devHost = '127.0.0.1'
const port = 16429
const url = 'http://' + devHost + ':' + port

export async function until(check, timeout = 20000) {
  const end = Date.now() + timeout
  do {
    const result = await check()
    if (result) return result
    await sleep(100)
  } while (Date.now() < end)
  throw Error('timeout')
}

async function environment(home, debugPort) {
  const system = process.env.SystemRoot
  const path = (...parts) => join(home, ...parts)
  const env = {
    SystemRoot: system, WINDIR: system, ComSpec: join(system, 'System32/cmd.exe'),
    ...Object.fromEntries(['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData',
      'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432', 'ALLUSERSPROFILE',
      'SystemDrive', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS']
      .filter((key) => process.env[key]).map((key) => [key, process.env[key]])),
    PATH: [path('bin'), join(system, 'System32'), system].join(';'),
    PATHEXT: '.EXE;.COM;.CMD;.BAT',
    HOME: home, USERPROFILE: home, HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2),
    APPDATA: path('AppData/Roaming'), LOCALAPPDATA: path('AppData/Local'),
    TEMP: path('AppData/Local/Temp'), TMP: path('AppData/Local/Temp'),
    CLAUDE_CONFIG_DIR: path('.claude'), CODEX_HOME: path('.codex'), QWEN_HOME: path('.qwen'),
    XDG_CONFIG_HOME: path('.config'), XDG_DATA_HOME: path('data'), XDG_CACHE_HOME: path('cache'),
    GIT_CONFIG_GLOBAL: path('gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_CEILING_DIRECTORIES: home, SWARMTERM_SETUP_WIZARD: 'off', SWARMTERM_DEV_HIDDEN: '1',
    SWARMTERM_BUZZKEY_DIR: path('buzzkey'), SWARMTERM_BUZZKEY_MUTEX: randomUUID(),
    SWARMTERM_BUZZKEY_RELEASES_URL: 'http://127.0.0.1:1/',
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: [
      '--remote-debugging-port=' + debugPort, '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
      ...denyExternal.map((arg) => arg.includes(' ') ? arg.replace('=', '="') + '"' : arg),
    ].join(' '),
  }
  // SHGetKnownFolderPath may expand %USERPROFILE% and check for these
  // directories independently of APPDATA and LOCALAPPDATA.
  for (const dir of ['bin', '.claude', '.codex', '.qwen', 'workspace',
    'AppData', 'AppData/Roaming', 'AppData/Local', 'AppData/LocalLow',
    'AppData/Local/Packages', 'AppData/Local/Temp'])
    await mkdir(path(dir))
  for (const folder of [env.APPDATA, env.LOCALAPPDATA]) await mkdir(join(folder, identifier))
  return env
}

async function fixture(home) {
  const bin = join(home, 'bin')
  const target = join(bin, 'codex.exe')
  for (const file of ['Cargo.toml', 'fixture.rs', 'supervisor.rs'])
    await copyFile(join(root, 'remote/native', file), join(home, file))
  execFileSync('cargo', ['build', '--offline', '--target-dir', join(home, 'target')],
    { cwd: home, windowsHide: true })
  await copyFile(join(home, 'target/debug/fixture.exe'), target)
  // SwarmTerm appends the registry PATH. Mask every probed CLI before it.
  for (const name of ['pwsh', 'powershell', 'claude', 'qwen', 'opencode', 'copilot', 'amp',
    'gemini', 'cursor-agent', 'agy', 'omp', 'git'])
    await copyFile(target, join(bin, name + '.exe'))
}

// A Rust panic can include an arbitrary path, URL, command or supplied value.
// Only retain a short tail in memory until the supervisor's startup verdict.
// Report known categories and numeric fields only, never raw stderr.
function startupDiagnostics(stream) {
  let tail = ''
  function collect(bytes) {
    tail = (tail + bytes.toString('utf8')).slice(-32768)
  }
  stream.on('data', collect)
  return (failed) => {
    stream.off('data', collect)
    stream.resume()
    const panic = tail.split('panicked at ').at(-1)
    const found = tail.includes('panicked at ')
    tail = ''
    if (!failed) return
    if (!found) {
      console.error('no Rust panic header captured')
      return
    }
    const location = panic.match(/(?:^|[\\/])(app|lib|main|mod|webview2|window|error|runtime)\.rs:(\d{1,7}):(\d{1,5}):/)
    if (location) console.error('panic source', location[1], Number(location[2]), Number(location[3]))
    // Tauri wraps setup -> runtime -> Wry, or setup -> tray/menu.
    // Reconstruct that message from fixed phrases; no arbitrary words,
    // paths, values or web content are allowed through.
    const category = ['Failed to setup app', 'error encountered during setup hook',
      'error while building tauri application', 'runtime error', 'failed to create window',
      'failed to create webview', 'Could not find the webview runtime', 'WebView2 error',
      'WindowsError', 'CallbackError', 'TaskCanceled', 'SendError', 'failed to send message',
      'failed to receive message', 'failed to get monitor', 'window not found',
      'webview not found', 'invalid window url', 'invalid url', 'invalid proxy url',
      'unknown path', 'failed to read current dir', 'menu error', 'tray icon error',
      'not on the main thread', 'invalid icon', 'not been initialized', 'already been initialized',
      'Access is denied', 'PermissionDenied', 'NotFound', 'InvalidInput', 'failed to write',
      'already exists', 'The system cannot find', 'Class not registered',
      'called `Result::unwrap()`', 'Invalid argument', 'The parameter is incorrect',
      'not supported', 'not installed', 'unspecified error', 'operation aborted']
    const message = panic.split(/\r?\n/).slice(1, 4).join(' ').toLowerCase()
    const phrases = category.filter((label) => message.includes(label.toLowerCase()))
    console.error('startup panic', phrases.join(' > ') || 'unclassified')
    for (const match of message.matchAll(/\b0x([\da-f]{8})\b/g))
      console.error('HRESULT', '0x' + Number.parseInt(match[1], 16).toString(16))
    for (const match of message.matchAll(/(?:os error |code: |hresult\(|#)(-?\d{1,10})\b/g))
      console.error('error number', Number(match[1]))
  }
}

async function attach(child, debugPort, step, diagnostics) {
  step('verify private WebView2 listener ownership')
  let reply = ''
  child.stdout.setEncoding('utf8').on('data', (data) => { reply += data })
  await until(() => {
    assert.equal(child.exitCode, null)
    return reply.includes('\n')
  }, 45000)
  diagnostics(reply.trim() !== 'owned')
  const exit = reply.trim().match(/^desktop-exited:(\d{1,10}):(\d{1,10})$/)
  if (exit) {
    step('desktop exited before WebView2 listener')
    console.error('desktop exit code', Number(exit[1]), 'total job processes', Number(exit[2]))
  }
  assert.equal(reply.trim(), 'owned')
  step('resolve verified browser endpoint')
  const host = '127.0.0.1:' + debugPort
  const info = await fetch('http://' + host + '/json/version', {
    redirect: 'error', signal: AbortSignal.timeout(5000),
  })
  const endpoint = new URL((await info.json()).webSocketDebuggerUrl)
  assert.equal(endpoint.origin, 'ws://' + host)
  assert.match(endpoint.pathname, /^\/devtools\/browser(?:\/[\da-f-]+)?$/i)
  step('connect to private WebView2 CDP')
  const browser = await chromium.connectOverCDP(endpoint.href, { timeout: 15000 })
  step('wait for isolated Vite page')
  const pages = () => browser.contexts().flatMap((c) => c.pages())
  try {
    return await until(() => pages().find((p) => p.url().startsWith(url + '/')), 45000)
  } catch (error) {
    console.error('CDP page count', pages().length, 'browser connected', browser.isConnected())
    throw error
  }
}

export async function run(exe, hosted, step, exercise, { tasks = false, interactive = false, phone: withPhone = !tasks } = {}) {
  assert.equal(process.platform, 'win32')
  assert.match(exe, /[\\/]debug[\\/]swarmterm\.exe$/i)
  // Resolve junctions before seeding transcripts or creating the isolated queue.
  const base = await realpath(join(root, tasks ? 'src-tauri/target' : 'node_modules'))
  const home = await mkdtemp(join(base, tasks ? '.tasks-native-' : '.remote-native-'))
  let vite, child, phone, stopped
  const created = [home]
  const system = join(process.env.SystemRoot, 'System32')
  try {
    // Choose a fresh explicit port as in scripts/perf/flood.ps1. WebView2
    // need not expose Chromium's DevToolsActivePort file at a known path.
    const probe = tcpServer()
    probe.listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const debugPort = probe.address().port
    probe.close()
    const env = await environment(home, debugPort)
    if (tasks && interactive) delete env.SWARMTERM_DEV_HIDDEN
    const cwd = join(home, 'workspace')
    const id = randomUUID()
    const catalog = await seedCatalog(home, cwd, id)
    const claude = await seedClaude(home)
    await fixture(home)
    const app = join(home, 'bin/swarmterm.exe')
    await copyFile(resolve(exe), app)
    if (tasks) {
      env.SWARMTERM_TASK_TEST_DIR = join(home, 'queue')
      env.SWARMTERM_TASK_QUEUE_ID = createHash('sha256').update(env.SWARMTERM_TASK_TEST_DIR.toLowerCase()).digest('hex')
      const runner = join(home, 'bin/swarmterm-task.exe')
      await copyFile(join(dirname(exe), 'swarmterm-task.exe'), runner)
      assert((await readFile(runner)).includes('SWARMTERM_TASK_TEST_DIR'), 'expected a debug runner')
    }
    if (hosted) await copyFile(join(dirname(exe), 'swarmterm-host.exe'), join(home, 'bin/swarmterm-host.exe'))
    const binary = await readFile(app)
    assert(binary.includes(identifier) && binary.includes(url) && binary.includes('SWARMTERM_DEV_HIDDEN'))
    if (tasks) assert(binary.includes('SWARMTERM_TASK_TEST_DIR'), 'expected a debug Tasks build')
    if (tasks && withPhone) assert(binary.includes('remote_task_sample'), 'expected a Remote Tasks build')

    step('isolated dev server')
    vite = await createServer({
      ...enrollmentIsolation,
      root, envFile: false, cacheDir: join(home, 'vite'),
      server: { host: devHost, port, strictPort: true, hmr: false, watch: null },
    })
    await vite.listen()
    if (withPhone) phone = await chromium.launch({ env, args: denyExternal })
    // Windows Known Folders may ignore APPDATA overrides. Claim only fresh
    // directories for this build; never reuse an installation or credentials.
    const folders = JSON.parse(execFileSync(join(system, 'WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command',
        '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ConvertTo-Json @([Environment]::GetFolderPath("ApplicationData"),[Environment]::GetFolderPath("LocalApplicationData"))'],
      { windowsHide: true, encoding: 'utf8' }).replace(/^\uFEFF/, ''))
    for (const folder of new Set(folders)) {
      assert(folder && existsSync(folder))
      const dir = join(folder, identifier)
      await mkdir(dir)
      created.push(dir)
    }
    // Keep Edge's profile on the Windows local profile volume, where WebView2
    // can set its sandbox ACLs. This directory was claimed exclusively above.
    assert.equal(folders.length, 2)
    env.WEBVIEW2_USER_DATA_FOLDER = join(folders[1], identifier, 'webview')
    await mkdir(env.WEBVIEW2_USER_DATA_FOLDER)

    step('isolated WebView2 launch and private CDP')
    let requested = false
    vite.httpServer.on('request', () => { requested = true })
    child = spawn(join(home, 'target/debug/supervisor.exe'), [String(debugPort)], {
      env, cwd: home, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    })
    // A descendant can keep stderr open after supervisor failure. Its pipe
    // lifetime must never gate the exit verdict or keep Node alive.
    let launched = false
    stopped = new Promise((done) => {
      child.once('spawn', () => { launched = true })
      child.once('exit', (code) => {
        child.stderr?.destroy()
        done(code === 0)
      })
      child.once('error', () => {
        child.stderr?.destroy()
        // A failed spawn has no native tree. The launch wait rejects below.
        done(!launched)
      })
    })
    await once(child, 'spawn')
    const diagnostics = startupDiagnostics(child.stderr)
    const page = await attach(child, debugPort, step, diagnostics).catch((error) => {
      console.error('startup diagnostics | Vite request', requested,
        'private EBWebView', existsSync(join(env.WEBVIEW2_USER_DATA_FOLDER, 'EBWebView')),
        'private browser state', existsSync(join(env.WEBVIEW2_USER_DATA_FOLDER, 'EBWebView/Local State')),
        'private renderer profile', existsSync(join(env.WEBVIEW2_USER_DATA_FOLDER, 'EBWebView/Default')),
        'supervisor running', child.exitCode === null)
      throw error
    })
    const mobile = await phone?.newPage({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block',
    })
    page.setDefaultTimeout(20000)
    mobile?.setDefaultTimeout(20000)
    await exercise({ page, mobile, cwd, id, bin: dirname(app), catalog, claude, queueId: env.SWARMTERM_TASK_QUEUE_ID })
  } finally {
    // The supervisor outlives the app and confirms its whole job is empty.
    // A nonzero exit is inconclusive. Keep every profile and endpoint for recovery.
    child?.stdin?.end()
    const closed = await Promise.allSettled([phone?.close(), vite?.close()])
    if ((stopped && !(await stopped)) || closed.some((r) => r.status === 'rejected')) {
      console.error('native remote shutdown unverified, retained test directories', created)
      throw Error('unverified process cleanup')
    }
    for (const path of created.reverse())
      await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
}
