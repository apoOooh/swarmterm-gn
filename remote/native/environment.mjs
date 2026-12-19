import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { createServer } from 'vite'
import { denyExternal } from './relay.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const identifier = 'com.apooooh.swarmterm.gn.remotenative'
const port = 16429
const url = 'http://localhost:' + port

export async function until(check, timeout = 20000) {
  const end = Date.now() + timeout
  do {
    const result = await check()
    if (result) return result
    await sleep(100)
  } while (Date.now() < end)
  throw Error('timeout')
}

async function seed(home, cwd, id) {
  const dir = join(home, '.codex/sessions/2026/01/01')
  await mkdir(dir, { recursive: true })
  const timestamp = '2026-01-01T10:00:00.000Z'
  const records = [
    { type: 'session_meta', payload: { id, cwd, source: 'cli' } },
    ...['user', 'assistant'].map((role) => ({
      type: 'response_item',
      payload: {
        role, type: 'message',
        content: [{
          type: role === 'user' ? 'input_text' : 'output_text',
          text: 'Offline history from ' + role,
        }],
      },
    })),
  ]
  await writeFile(join(dir, 'rollout-2026-01-01T10-00-00-' + id + '.jsonl'),
    records.map((r) => JSON.stringify({ timestamp, ...r })).join('\n') + '\n')
  await writeFile(join(cwd, 'remote-fixture.txt'), id)
}

async function environment(home) {
  const system = process.env.SystemRoot
  const path = (...parts) => join(home, ...parts)
  const env = {
    SystemRoot: system, WINDIR: system, ComSpec: join(system, 'System32/cmd.exe'),
    PATH: [path('bin'), join(system, 'System32'), system].join(';'),
    PATHEXT: '.EXE;.COM;.CMD;.BAT',
    HOME: home, USERPROFILE: home, HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2),
    APPDATA: path('Roaming'), LOCALAPPDATA: path('Local'), TEMP: path('tmp'), TMP: path('tmp'),
    CLAUDE_CONFIG_DIR: path('.claude'), CODEX_HOME: path('.codex'), QWEN_HOME: path('.qwen'),
    XDG_CONFIG_HOME: path('.config'), XDG_DATA_HOME: path('data'), XDG_CACHE_HOME: path('cache'),
    GIT_CONFIG_GLOBAL: path('gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_CEILING_DIRECTORIES: home, SWARMTERM_SETUP_WIZARD: 'off', SWARMTERM_DEV_HIDDEN: '1',
    SWARMTERM_BUZZKEY_DIR: path('buzzkey'), SWARMTERM_BUZZKEY_MUTEX: randomUUID(),
    SWARMTERM_BUZZKEY_RELEASES_URL: 'http://127.0.0.1:1/',
    WEBVIEW2_USER_DATA_FOLDER: path('webview'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: [
      ...denyExternal.map((arg) => arg.includes(' ') ? arg.replace('=', '="') + '"' : arg),
      '--remote-debugging-port=0', '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    ].join(' '),
  }
  for (const dir of ['bin', 'Roaming', 'Local', 'tmp', '.claude', '.codex', '.qwen', 'workspace', 'webview'])
    await mkdir(path(dir))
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

async function attach(child, profile) {
  // Obtain the *browser-specific* endpoint from this launch's new private
  // profile. Do not query or attach to a fixed/global debug port.
  const endpoint = await until(async () => {
    assert.equal(child.exitCode, null)
    for (const folder of [profile, join(profile, 'EBWebView')]) {
      const file = await readFile(join(folder, 'DevToolsActivePort'), 'utf8').catch(() => '')
      const [number, path] = file.trim().split(/\r?\n/)
      if (/^\d+$/.test(number) && /^\/devtools\/browser\/[\da-f-]+$/i.test(path))
        return 'ws://127.0.0.1:' + number + path
    }
  })
  const browser = await chromium.connectOverCDP(endpoint, { timeout: 15000 })
  return until(() => browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith(url + '/')))
}

export async function run(exe, hosted, step, exercise) {
  assert.equal(process.platform, 'win32')
  assert.match(exe, /[\\/]debug[\\/]swarmterm\.exe$/i)
  const home = await mkdtemp(join(root, 'node_modules/.remote-native-'))
  let vite, child, phone, stopped
  const created = [home]
  const system = join(process.env.SystemRoot, 'System32')
  try {
    const env = await environment(home)
    const cwd = join(home, 'workspace')
    const id = randomUUID()
    await seed(home, cwd, id)
    await fixture(home)
    const app = join(home, 'bin/swarmterm.exe')
    await copyFile(resolve(exe), app)
    if (hosted) await copyFile(join(dirname(exe), 'swarmterm-host.exe'), join(home, 'bin/swarmterm-host.exe'))
    const binary = await readFile(app)
    assert(binary.includes(identifier) && binary.includes(url) && binary.includes('SWARMTERM_DEV_HIDDEN'))

    step('isolated dev server')
    vite = await createServer({
      root, envFile: false, cacheDir: join(home, 'vite'),
      server: { host: 'localhost', port, strictPort: true, hmr: false, watch: null },
    })
    await vite.listen()
    phone = await chromium.launch({ env, args: denyExternal })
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

    step('hidden WebView2 launch and private CDP')
    child = spawn(join(home, 'target/debug/supervisor.exe'), [], {
      env, cwd: home, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true,
    })
    stopped = new Promise((done) => child.once('close', (code) => done(code === 0)))
    await new Promise((ok, fail) => child.once('spawn', ok).once('error', fail))
    const page = await attach(child, env.WEBVIEW2_USER_DATA_FOLDER)
    const mobile = await phone.newPage({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block',
    })
    page.setDefaultTimeout(20000)
    mobile.setDefaultTimeout(20000)
    await exercise({ page, mobile, cwd, id, bin: dirname(app) })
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
