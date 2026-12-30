import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { runJobs } from './ci-jobs.mjs'
import { checkRelease } from './release-check.mjs'

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const common = git('rev-parse', '--path-format=absolute', '--git-common-dir')
const state = join(common, 'swarm-ci')
const files = ['local-ci.mjs', 'ci-jobs.mjs', 'ci-cache.mjs', 'release-check.mjs']
const read = path => readFileSync(path, 'utf8').replaceAll('\r\n', '\n')
const hook = '#!/bin/sh\n# Swarmterm local CI\nexec node "$(git rev-parse --git-common-dir)/swarm-ci/local-ci.mjs" hook "$@"\n'
const workflow = '28d023f9d57cc23209d93dc718ef94ab0d943a3a'
const [mode, arg, url] = process.argv.slice(2)
mkdirSync(state, { recursive: true })

function install() {
  if (git('config', '--get-regexp', '^core[.]hookspath$|^core[.]repositoryformatversion$').match(/core\.hookspath/i))
    throw Error('Custom hooksPath configured. Chain the Swarmterm gate in that hook.')
  const path = join(common, 'hooks', 'pre-push')
  mkdirSync(dirname(path), { recursive: true })
  if (existsSync(path) && read(path) !== hook) throw Error('Existing pre-push hook preserved. Chain the gate manually.')
  for (const file of files) writeFileSync(join(state, file), read(join(import.meta.dirname, file)))
  writeFileSync(path, hook, { mode: 0o755 })
  console.log('Installed shared pre-push hook at', path)
}

async function verify(sha) {
  if (git('rev-parse', sha + ':.github/workflows/ci.yml') !== workflow)
    throw Error('CI changed. Compare ci-jobs.mjs to ci.yml and update the reviewed workflow blob ID.')
  const hash = createHash('sha256').update(process.version + process.platform + git('--version'))
  for (const file of files) {
    const source = read(join(import.meta.dirname, file))
    if (git('show', sha + ':scripts/' + file) !== source.trim())
      throw Error('Gate differs from outgoing commit. Review changes and run node scripts/local-ci.mjs install.')
    hash.update(source)
  }
  const runner = process.env.SWARMTERM_TASK_RUNNER
  if (!runner || !isAbsolute(runner)) throw Error('Open a Swarmterm pane or set SWARMTERM_TASK_RUNNER to the absolute task runner path.')
  hash.update(readFileSync(runner))
  process.env.PATH = join(state, 'bin') + delimiter + process.env.PATH
  if (process.platform === 'win32') {
    for (const command of ['rustc -Vv', 'cargo deny --version', 'gitleaks version', 'python -m reuse --version', 'npm --version']) {
      hash.update(execFileSync('cmd.exe', ['/d', '/c', command]))
    }
  }
  const marker = join(state, sha + '-' + hash.digest('hex') + '.ok')
  if (existsSync(marker) && Date.now() - statSync(marker).mtimeMs < 3600000) {
    console.log('Local CI passed within the last hour for', sha)
    return
  }
  const logs = mkdtempSync(join(state, 'run-'))
  const cwd = join(dirname(dirname(common)), 'swarm-check-' + logs.slice(-6))
  console.log('Checking', sha, 'Logs:', logs)
  git('worktree', 'add', '--detach', cwd, sha)
  try {
    await runJobs(cwd, runner, logs)
  } finally {
    if (git('-C', cwd, 'rev-parse', '--show-toplevel') !== cwd.replaceAll('\\', '/'))
      throw Error('Unexpected checkout path. Inspect ' + cwd)
    git('worktree', 'remove', '--force', cwd)
  }
  writeFileSync(marker, sha)
}

async function main(updates) {
  if (mode === 'install') return install()
  if (mode === 'check') return verify(git('rev-parse', '--verify', '--end-of-options', (arg || 'HEAD') + '^{commit}'))
  if (mode !== 'hook') throw Error('Use install or check [commit]')
  if (updates.length !== 1) throw Error('Push dev, main and version tags separately after each CI run.')
  const [, sha, ref, old] = updates[0]
  if (/^0+$/.test(sha)) throw Error('Refusing to delete ' + ref)
  if (!/^0+$/.test(old)) {
    if (ref.startsWith('refs/tags/')) throw Error('Version tags are immutable')
    git('merge-base', '--is-ancestor', old, sha)
  }
  if (ref === 'refs/heads/dev') await verify(sha)
  else checkRelease(ref, sha, url, undefined, old)
}

// Git exports the parent repository context to hooks. Child checkouts must resolve their own.
for (const key of git('rev-parse', '--local-env-vars').split(/\r?\n/)) delete process.env[key]
const lock = join(state, 'running')
try {
  const updates = mode === 'hook' ? read(0).trim().split('\n').map(line => line.split(' '))
    .filter(([, , ref]) => /^refs\/(heads\/(dev|main)$|tags\/v)/.test(ref)) : []
  if (mode === 'hook' && !updates.length) process.exit(0)
  mkdirSync(lock)
  try { await main(updates) } finally { rmdirSync(lock) }
} catch (error) {
  console.error('Swarmterm pre-push blocked:', error.message)
  process.exitCode = 1
}
