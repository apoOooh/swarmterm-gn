import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'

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
