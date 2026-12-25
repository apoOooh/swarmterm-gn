import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

function command(program, ...args) {
  return execFileSync(program, args, { encoding: 'utf8', timeout: 30_000 }).trim()
}

function prerequisite(remoteUrl, branch, run) {
  const repo = remoteUrl.match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i)?.[1]
  if (!repo) throw new Error('Release checks require a GitHub HTTPS or SSH push URL.')
  const ref = `refs/heads/${branch}`
  const [sha, name] = run('git', 'ls-remote', '--refs', '--', remoteUrl, ref).split(/\s+/)
  if (name !== ref || !/^[0-9a-f]{40}$/.test(sha)) throw new Error(`Missing remote ${branch} tip.`)
  return { repo, branch, sha, remoteUrl }
}

function green({ repo, branch, sha, remoteUrl }, run) {
  // Only the latest push run counts. Filtering by success would hide failed reruns.
  const [ci] = JSON.parse(run('gh', 'run', 'list', '--repo', `github.com/${repo}`,
    '--workflow', 'ci.yml', '--event', 'push', '--branch', branch, '--commit', sha,
    '--limit', '1', '--json', 'event,headBranch,headSha,status,conclusion,url'))
  if (!ci) return false
  if (ci.headSha !== sha || ci.headBranch !== branch || ci.event !== 'push') {
    throw new Error(`Unexpected CI run for ${branch} at ${sha}.`)
  }
  if (ci.status !== 'completed') return false
  if (ci.conclusion !== 'success') throw new Error(`CI on ${branch} at ${sha} ended with ${ci.conclusion}: ${ci.url}`)
  if (prerequisite(remoteUrl, branch, run).sha !== sha) throw new Error(`Remote ${branch} moved. Check again.`)
  return true
}

export function checkRelease(ref, sha, remoteUrl, run = command, oldMain) {
  const main = ref === 'refs/heads/main'
  const tip = prerequisite(remoteUrl, main ? 'dev' : 'main', run)
  const resolve = (rev) => run('git', 'rev-parse', '--verify', rev)
  if (main) {
    if (run('git', 'show', '-s', '--format=%P', sha) !== `${oldMain} ${tip.sha}`) {
      throw new Error(`Use git merge --no-ff to merge remote dev (${tip.sha}) into the current remote main.`)
    }
    if (resolve(`${sha}^{tree}`) !== resolve(`${tip.sha}^{tree}`)) {
      throw new Error('The main tree must match remote dev exactly.')
    }
  } else {
    if (!/^refs\/tags\/v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(ref)) {
      throw new Error('Release tag must be v<major>.<minor>.<patch>.')
    }
    if (run('git', 'cat-file', '-t', sha) !== 'tag') throw new Error('Create an annotated release tag with git tag -a.')
    if (resolve(`${sha}^{commit}`) !== tip.sha) throw new Error(`Tag the remote main tip (${tip.sha}).`)
    const { version } = JSON.parse(run('git', 'show', `${tip.sha}:package.json`))
    if (ref !== `refs/tags/v${version}`) throw new Error(`Release tag must match package.json version ${version}.`)
  }
  if (!green(tip, run)) {
    throw new Error(`No completed CI for ${tip.branch} at ${tip.sha}. Run node scripts/release-check.mjs --wait ${tip.branch}`)
  }
}

async function cli(args) {
  const wait = args.includes('--wait')
  const [branch] = args.filter((arg) => arg !== '--wait')
  if (!['dev', 'main'].includes(branch) || args.length !== (wait ? 2 : 1)) {
    throw new Error('Usage: node scripts/release-check.mjs [--wait] dev|main')
  }
  const url = command('git', 'remote', 'get-url', '--push', 'origin')
  const tip = prerequisite(url, branch, command)
  console.log(`Checking CI on ${branch} at ${tip.sha}`)
  const deadline = Date.now() + 60 * 60_000
  while (!green(tip, command)) {
    if (!wait || Date.now() >= deadline) throw new Error(`No completed CI for ${branch} at ${tip.sha}.`)
    await sleep(15_000)
  }
  console.log('CI passed.')
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  cli(process.argv.slice(2)).catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
