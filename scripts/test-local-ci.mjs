import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { runWithCache } from './ci-cache.mjs'

const reset = {
  code: 101,
  stderr: 'sccache: error: failed to execute compile\nsccache: caused by: Failed to send data to or receive data from server\nsccache: caused by: Failed to read response header\nsccache: caused by: An existing connection was forcibly closed by the remote host. (os error 10054)\n'
}
const passed = { code: 0, stderr: '' }
const rejected = { code: 101, stderr: 'error[E0308]: mismatched types' }
async function cacheScenario(sequence, wrappers, expected) {
  const calls = []
  const env = { RUSTC_WRAPPER: 'sccache' }
  const waits = []
  const code = await runWithCache('cargo', ['test', '--locked'], env, async (bin, args, current) => {
    assert.equal(bin, 'cargo')
    assert.deepEqual(args, ['test', '--locked'])
    assert.equal(current.SCCACHE_IGNORE_SERVER_IO_ERROR, '1')
    calls.push(current.RUSTC_WRAPPER)
    return sequence.shift()
  }, async ms => { waits.push(ms) })
  assert.equal(code, expected)
  assert.deepEqual(calls, wrappers)
  assert.deepEqual(waits, wrappers.length > 1 ? [3000] : [])
  assert.deepEqual(env, { RUSTC_WRAPPER: 'sccache' })
}

test('cache retries the same command once before local fallback, without changing later jobs', async () => {
  await cacheScenario([passed], ['sccache'], 0)
  await cacheScenario([reset, passed], ['sccache', 'sccache'], 0)
  await cacheScenario([reset, reset, passed], ['sccache', 'sccache', ''], 0)
  await cacheScenario([reset, reset, rejected], ['sccache', 'sccache', ''], 101)
})

test('cache never retries a real diagnostic, test failure or interrupted command', async () => {
  await cacheScenario([rejected], ['sccache'], 101)
  await cacheScenario([reset, rejected], ['sccache', 'sccache'], 101)
  await cacheScenario([{ code: null, stderr: reset.stderr }], ['sccache'], 1)
  await cacheScenario([{ code: 101, stderr: 'error: test failed\n' + reset.stderr }], ['sccache'], 101)
  await cacheScenario([{ code: 101, stderr: rejected.stderr + '\n' + reset.stderr }], ['sccache'], 101)
  await cacheScenario([{ code: 1, stderr: 'network reset (os error 10054)' }], ['sccache'], 1)
  assert.equal(execFileSync(process.execPath, ['scripts/ci-cache.mjs', 'cargo', '--version'], { encoding: 'utf8' }).trim(),
    execFileSync('cargo', ['--version'], { encoding: 'utf8' }).trim())
})

test('real pushes use the outgoing commit, enforce failure and cache only success', t => {
  const temp = mkdtempSync(join(process.cwd(), 'gate-fixture-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const cwd = join(temp, 'client')
  const remote = join(temp, 'remote.git')
  const env = { ...process.env, SWARMTERM_TASK_RUNNER: join(temp, 'task runner.exe') }
  const run = (bin, ...args) => execFileSync(bin, args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim()
  const git = (...args) => run('git', ...args)
  mkdirSync(cwd)
  git('init', '-b', 'topic')
  git('init', '--bare', remote)
  git('config', 'user.email', 'test@example.org')
  git('config', 'user.name', 'Test')
  git('config', 'commit.gpgsign', 'false')
  git('remote', 'add', 'origin', remote)
  mkdirSync(join(cwd, 'scripts'))
  mkdirSync(join(cwd, '.github/workflows'), { recursive: true })
  const workflow = '.github/workflows/ci.yml'
  copyFileSync(workflow, join(cwd, workflow))
  copyFileSync('scripts/ci-cache.mjs', join(cwd, 'scripts/ci-cache.mjs'))
  copyFileSync('scripts/local-ci.mjs', join(cwd, 'scripts/local-ci.mjs'))
  writeFileSync(env.SWARMTERM_TASK_RUNNER, 'fixture')
  writeFileSync(join(cwd, 'scripts/release-check.mjs'), 'export function checkRelease(){throw Error("CI pending")}')
  writeFileSync(join(cwd, 'scripts/ci-jobs.mjs'), [
    'import {appendFileSync,readFileSync} from "node:fs"',
    'export function runJobs(cwd, runner){',
    'appendFileSync(runner+".runs","x")',
    'if(readFileSync(cwd+"/test","utf8")!=="pass") throw Error("failed fixture")',
    '}'
  ].join('\n'))
  const install = () => run(process.execPath, 'scripts/local-ci.mjs', 'install')
  const hook = join(cwd, '.git/hooks/pre-push')
  writeFileSync(hook, '# existing')
  assert.throws(install, /preserved/)
  rmSync(hook)
  install()
  const commit = value => {
    writeFileSync(join(cwd, 'test'), value)
    git('add', '.')
    git('commit', '-m', value)
  }
  commit('fail')
  const bad = git('rev-parse', 'HEAD')
  commit('pass')
  const push = (src = 'HEAD', dest = 'dev') => git('push', 'origin', src + ':refs/heads/' + dest)
  const runner = env.SWARMTERM_TASK_RUNNER
  delete env.SWARMTERM_TASK_RUNNER
  assert.throws(() => push(bad), /SWARMTERM_TASK_RUNNER/)
  env.SWARMTERM_TASK_RUNNER = runner
  assert.throws(() => push(bad), /failed fixture/)
  assert.equal(git('ls-remote', 'origin'), '')
  assert.throws(() => push(bad), /failed fixture/)
  writeFileSync(join(cwd, 'test'), 'dirty')
  run(process.execPath, 'scripts/local-ci.mjs', 'check')
  push()
  assert.equal(readFileSync(env.SWARMTERM_TASK_RUNNER + '.runs', 'utf8'), 'xxx')
  assert.throws(() => push('HEAD', 'main'), /CI pending/)
  assert.throws(() => push(''), /Refusing to delete/)
  writeFileSync(join(cwd, workflow), 'changed')
  commit('drift')
  assert.throws(() => push(), /CI changed/)
  push('HEAD', 'topic')
})
