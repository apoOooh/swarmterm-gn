import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

async function browserPort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  server.close()
  await once(server, 'close')
  // Vite strictPort and Playwright's CI setting forbid fallback or reuse
  // if another process takes the port before the queued job starts.
  return String(port)
}

// Drain every child before the caller removes the detached checkout.
async function parallel(...jobs) {
  const results = await Promise.allSettled(jobs)
  const failures = results.filter(result => result.status === 'rejected')
  if (failures.length) throw new Error(failures.map(result => result.reason.message).join('\n'))
}

export async function runJobs(cwd, runner, logs) {
  if (process.versions.node.split('.')[0] !== '24') throw new Error('Local CI requires Node 24')
  const { stdout } = await exec('git', ['rev-parse', '--is-shallow-repository'], { cwd })
  if (stdout.trim() !== 'false') throw new Error('Gitleaks requires the full commit history')
  const deny = await exec('cargo', ['deny', '--version'], { cwd })
  if (deny.stdout.trim() !== 'cargo-deny 0.20.2') throw new Error('Install cargo-deny 0.20.2 as described in docs/release-process.md')

  const env = { ...process.env, CI: 'true', PYTHONUTF8: '1' }
  for (const key of ['TAURI_DEV_HOST', 'RUSTUP_TOOLCHAIN', 'CARGO_TARGET_DIR', 'GITLEAKS_CONFIG', 'GITLEAKS_CONFIG_TOML']) {
    delete env[key]
  }

  // Older installed runners still need cmd redirection.
  const { stdout: help } = await exec(runner, ['-Help'], { cwd })
  const tee = help.includes('-LogFile') && help.includes('-Title')
  async function job(name, kind, minutes, commands) {
    const log = join(logs, name + '.log')
    console.log('[local CI]', name, 'started')
    // The task runner passes -Run to cmd.exe. Keep checkout paths out of the
    // command string and expand the quoted log path only inside cmd.
    const run = `(${commands.join(' && ')} && echo passed> "%SW_CI_LOG%.done")` + (tee ? '' : ' > "%SW_CI_LOG%" 2>&1')
    try {
      // The scheduler integration tests compare inherited CPU topology
      // across multiple processes. Keep their outer affinity fixed.
      const affinity = name === 'rust' ? ['-NoRebalance'] : []
      await exec(runner, ['-Cwd', cwd, '-Kind', kind,
        ...affinity, ...(tee ? ['-Title', 'CI ' + name, '-LogFile', log] : []),
        '-MaxRunMinutes', String(minutes), '-Run', run], {
        cwd, windowsHide: true, env: { ...env, SW_CI_LOG: log },
      })
    } catch (error) {
      throw new Error(`${name} failed (${error.code ?? error.signal}). See ${log}\n${error.stdout ?? ''}${error.stderr ?? ''}`)
    }
    // A wrapper returning zero without executing the entire chain is not a pass.
    if ((await readFile(log + '.done', 'utf8')).trim() !== 'passed') throw new Error(`Incomplete ${name} job. See ${log}`)
    console.log('[local CI]', name, 'passed')
  }

  // Scan only the outgoing commit and its ancestors, excluding unrelated
  // local refs. Both npm trees are verified before running project scripts.
  await parallel(
    job('secrets', 'test', 15, ['gitleaks git --log-opts=HEAD --redact --verbose']),
    job('licensing', 'test', 10, ['python -m reuse lint']),
    job('rust-policy', 'test', 20, [
      'rustup toolchain install',
      'cd src-tauri',
      'cargo fmt --check',
      'cargo deny check advisories licenses bans sources',
    ]),
    job('npm', 'build', 20, [
      'npm ci --ignore-scripts',
      'npm rebuild esbuild',
      'npm audit signatures',
      'npm audit --omit=dev --audit-level=high',
      'cd remote\\gateway',
      'npm ci --ignore-scripts',
      'npm audit signatures',
      'npm audit --omit=dev --audit-level=high',
    ]),
  )

  // Both renderers write dist. Leave the standard one in place for Rust.
  await parallel(
    job('frontend', 'test', 20, [
      'node --test scripts/test-local-ci.mjs',
      'npx tsc --noEmit',
      'npm test -- --maxWorkers=4',
    ]),
    job('renderers', 'build', 20, ['npm run build:corp', 'npm run build']),
    job('gateway', 'test', 20, [
      'npm run remote:build',
      'npx playwright install chromium',
      'cd remote\\gateway',
      'npm test',
    ]),
  )

  // The runner strips inherited SWARMTERM_* variables. Set Playwright's port inside the job.
  const port = await browserPort()
  env.SW_CI_TRACES = join(logs, 'test-results')
  // Keep the browser out of the Rust compiler's peak memory window.
  await job('e2e', 'test', 30, [
    `set "SWARMTERM_CI_PORT=${port}"`,
    'npm run test:e2e -- --workers=2 --output "%SW_CI_TRACES%"',
  ])
  // This Windows host builds both editions without the speech engine.
  await job('rust', 'test', 90, [
    'cd src-tauri',
    'node ../scripts/ci-cache.mjs cargo clippy --locked --all-targets --no-default-features -- -D warnings',
    'node ../scripts/ci-cache.mjs cargo clippy --locked --all-targets --no-default-features --features corp -- -D warnings',
    'node ../scripts/ci-cache.mjs cargo test --locked --no-default-features --features corp --lib',
    'node ../scripts/ci-cache.mjs cargo test --locked --no-default-features',
  ])
  // The host and the supervisor exercise real Windows pipes against test CLIs.
  env.SW_BOOT_TEST_NODE = process.execPath
  env.SW_TEST_HOST = join(cwd, 'src-tauri', 'target', 'debug', 'swarmterm-host.exe')
  env.SW_TEST_RUNTIME = join(cwd, 'remote', 'boot', 'dist', 'runtime.mjs')
  await job('boot', 'test', 30, [
    'node scripts/ci-cache.mjs cargo test --locked --manifest-path src-tauri/Cargo.toml --no-default-features --lib -- --ignored --exact remote_boot::tests::isolated_supervisor_handshake_and_desktop_handoff',
    'node scripts/ci-cache.mjs cargo build --locked --manifest-path src-tauri/Cargo.toml -p swarmterm-host --no-default-features',
    'npm run remote:boot:test',
    'pwsh -NoProfile -File scripts/remote-boot/Test-RemoteBoot.ps1',
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/remote-boot/Test-RemoteBoot.ps1',
  ])
  // Inspect each actual archive before the other edition overwrites the
  // shared release binaries. No installer is launched on the workstation.
  const { version } = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'))
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid release version')
  for (const corp of [true, false]) {
    const product = corp ? 'Swarmterm GN Corp' : 'Swarmterm GN'
    const config = corp ? ' --config src-tauri/tauri.corp.conf.json' : ''
    const features = corp ? ' --features corp' : ''
    const bundle = corp ? '' : ' -BootBundle remote/boot/dist/swarmterm-boot.mjs'
    const setup = `src-tauri/target/release/bundle/nsis/${product}_${version}_x64-setup.exe`
    await job(corp ? 'desktop-corp' : 'desktop', 'build', 90, [
      `node scripts/ci-cache.mjs tauri build --bundles nsis${config} -- --locked --no-default-features${features}`,
      ...(corp ? [] : [
        'pwsh -NoProfile -File scripts/remote-boot/Test-Installer.ps1',
        'pwsh -NoProfile -File scripts/remote-upgrade/Test-Upgrade.ps1 -Scenario payload',
      ]),
      `pwsh -NoProfile -File scripts/release/verify-windows-payload.ps1 -SetupPath "${setup}" -ReleaseVersion ${version}${bundle}`,
    ])
  }
}
