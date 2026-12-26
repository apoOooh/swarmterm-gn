import assert from 'node:assert/strict'
import { checkRelease } from './release-check.mjs'

const { test } = process.env.VITEST ? await import('vitest') : await import('node:test')
const main = 'refs/heads/main'
const tag = 'refs/tags/v1.2.3'
const tip = 'a'.repeat(40)
const candidate = 'b'.repeat(40)
const oldMain = 'c'.repeat(40)
const url = 'git@github.com:example/project.git'

function check(ref, {
  parents = `${oldMain} ${tip}`, tree = 'same', type = 'tag', target = tip,
  version = '1.2.3', ci = {}, missing = false, moved = false
} = {}) {
  const branch = ref === main ? 'dev' : 'main'
  let remote = tip
  const run = (program, ...args) => {
    if (program === 'gh') {
      assert.deepEqual(args, ['run', 'list', '--repo', 'github.com/example/project',
        '--workflow', 'ci.yml', '--event', 'push', '--branch', branch, '--commit', tip,
        '--limit', '1', '--json', 'event,headBranch,headSha,status,conclusion,url'])
      const success = { event: 'push', headBranch: branch, headSha: tip, status: 'completed', conclusion: 'success' }
      if (moved) remote = candidate
      return JSON.stringify(ci ? [{ ...success, ...ci }, success] : [])
    }
    switch (args.join(' ')) {
      case `ls-remote --refs -- ${url} refs/heads/${branch}`: return missing ? '' : `${remote}\trefs/heads/${branch}`
      case `show -s --format=%P ${candidate}`: return parents
      case `show ${tip}:package.json`: return JSON.stringify({ version })
      case `rev-parse --verify ${tip}^{tree}`: return 'same'
      case `rev-parse --verify ${candidate}^{tree}`: return tree
      case `cat-file -t ${candidate}`: return type
      case `rev-parse --verify ${candidate}^{commit}`: return target
      default: assert.fail(args.join(' '))
    }
  }
  checkRelease(ref, candidate, url, run, oldMain)
}

test('main must merge remote dev into the previous main tip and match the dev tree', () => {
  check(main)
  assert.throws(() => check(main, { missing: true }), /Missing remote dev/)
  for (const parents of [tip, `${tip} ${oldMain}`, `${candidate} ${tip}`, `${oldMain} ${tip} ${candidate}`]) {
    assert.throws(() => check(main, { parents }), /merge remote dev/)
  }
  assert.throws(() => check(main, { tree: 'changed' }), /tree/)
})

test('only annotated version tags pointing at the exact remote main tip pass', () => {
  check(tag)
  assert.throws(() => check('refs/tags/v1'), /Release tag must/)
  assert.throws(() => check(tag, { type: 'commit' }), /annotated/)
  assert.throws(() => check(tag, { target: candidate }), /remote main tip/)
  assert.throws(() => check(tag, { version: '1.2.4' }), /package.json version/)
})

test('the prerequisite branch must stay at the tested commit through the CI lookup', () => {
  for (const ref of [main, tag]) assert.throws(() => check(ref, { moved: true }), /moved/)
})

test('both transitions require the latest successful push CI for the exact branch and SHA', () => {
  for (const ref of [main, tag]) {
    for (const ci of [null, { status: 'queued' }, { status: 'in_progress' }]) {
      assert.throws(() => check(ref, { ci }), /No completed CI/)
    }
    for (const ci of [{ event: 'pull_request' }, { headBranch: 'other' }, { headSha: candidate }]) {
      assert.throws(() => check(ref, { ci }), /Unexpected CI/)
    }
    for (const conclusion of ['failure', 'cancelled', 'skipped']) {
      assert.throws(() => check(ref, { ci: { conclusion } }), /ended with/)
    }
  }
})
