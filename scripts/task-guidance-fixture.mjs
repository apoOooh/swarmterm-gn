// Runs in a disposable ConPTY. Never copy a bearer, URL, path, config or
// network response into the test report. The parent sees only a pass marker.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { createInterface } from 'node:readline'
import { join } from 'node:path'

const [, , tag, agent, expected, launch] = process.argv
const env = process.env
const exe = join(env.HOME, 'bin', 'swarmterm.exe')
const enabled = expected === 'yes'
const token = env.SWARMTERM_SESSION
const url = env.SWARMTERM_MCP_URL
const initialized = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'capture', version: '1' } }
const rpc = (id, method, params = {}) => ({ jsonrpc: '2.0', ...(id ? { id } : {}), method, params })
const help = { name: 'tasks.help', arguments: {} }
let stage = 'env'

function http(data, headers) {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'POST', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + token, ...headers },
    }, res => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({
        status: res.statusCode,
        session: res.headers['mcp-session-id'],
        body: body.split('\n').find(line => /^data:\s*\{/.test(line))?.slice(5) ?? body,
      }))
    })
    req.on('error', reject)
    req.end(JSON.stringify(data))
  })
}
function verify(result) {
  const text = result?.content?.[0]?.text
  assert.equal(typeof text, 'string')
  assert.equal(text.includes('SWARMTERM_TASK_RUNNER'), enabled)
  assert(!text.includes(token))
  if (!enabled) assert.equal(text, 'Task guidance unavailable.')
}

async function relay(outside) {
  const child = spawn(exe, ['--mcp-stdio'], {
    env: outside ? { ...env, SWARMTERM_SESSION: '' } : env,
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  })
  const stream = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const post = data => child.stdin.write(JSON.stringify(data) + '\n')
  const call = async data => {
    post(data)
    for (;;) {
      const row = await stream.next()
      assert(!row.done)
      const msg = JSON.parse(row.value)
      if (msg.id === data.id) return msg
    }
  }
  try {
    const init = await call(rpc(1, 'initialize', initialized))
    if (!outside) {
      assert(init.result.instructions.includes('tasks.help'))
      assert(!init.result.instructions.includes('SWARMTERM_TASK_RUNNER'))
    }
    post(rpc(null, 'notifications/initialized'))
    const list = (await call(rpc(2, 'tools/list'))).result.tools
    if (outside) return assert.equal(list.length, 0)
    const description = list.find(tool => tool.name === 'tasks.help')
    assert(description?.annotations?.readOnlyHint)
    assert(!description.description.includes('SWARMTERM_TASK_RUNNER'))
    verify((await call(rpc(3, 'tools/call', help))).result)
    const refused = await call(rpc(4, 'tools/call', { ...help, arguments: { command: 'ignored' } }))
    assert(refused.error || refused.result?.isError)
  } finally {
    child.stdin.end()
    child.kill()
  }
}

function hook(name, overrides = {}) {
  const result = spawnSync(exe, [agent === 'codex' ? '--codex-session-hook' : '--hook'], {
    env: { ...env, ...overrides }, encoding: 'utf8', windowsHide: true, timeout: 5000,
    input: JSON.stringify({ hook_event_name: name, session_id: randomUUID() }),
  })
  assert.equal(result.status, 0)
  return result.stdout.trim()
}

try {
  assert(/^[a-z0-9-]+$/.test(tag))
  assert(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(url))
  assert(/^[a-f0-9]{64}$/.test(token))
  assert(env.SWARMTERM_TASK_RUNNER && env.SWARMTERM_TASK_QUEUE_ID)
  assert.equal(!!env.SWARMTERM_TASK_HELP, launch === 'yes')
  stage = 'hook'
  const out = hook('SessionStart')
  if (enabled && ['claude-code', 'codex'].includes(agent)) {
    const { hookSpecificOutput: h } = JSON.parse(out)
    assert.equal(h.hookEventName, 'SessionStart')
    assert.equal(h.additionalContext, env.SWARMTERM_TASK_HELP)
  } else assert.equal(out, '')
  assert.equal(hook('SessionEnd'), '')
  assert.equal(hook('SessionStart', { SWARMTERM_TASK_RUNNER: '' }), '')
  assert.equal(hook('SessionStart', { SWARMTERM_PTY_GENERATION: randomUUID() }), '')
  assert.equal(hook('SessionStart', { SWARMTERM_SESSION: '' }), '')
  stage = 'http'
  const init = rpc(1, 'initialize', initialized)
  assert.equal((await http(init, { Origin: 'https://example.invalid' })).status, 403)
  assert.equal((await http(init, { Authorization: 'Bearer invalid' })).status, 401)
  stage = 'initialize'
  const { session, status } = await http(init)
  stage = 'initialize-' + status
  assert.equal(status, 200)
  assert(session)
  const headers = { 'Mcp-Session-Id': session, 'MCP-Protocol-Version': initialized.protocolVersion }
  await http(rpc(null, 'notifications/initialized'), headers)
  const listing = await http(rpc(2, 'tools/list'), headers)
  stage = 'listing-' + listing.status
  const list = JSON.parse(listing.body)
  assert(list.result.tools.some(t => t.name === 'tasks.help'))
  const call = await http(rpc(3, 'tools/call', help), headers)
  stage = 'call-' + call.status
  verify(JSON.parse(call.body).result)
  if (process.argv[6] === 'jobs') {
    let seq = 20
    const tool = async (op, args = {}, fail = false) => {
      stage = 'task-' + op
      const response = await http(rpc(++seq, 'tools/call', { name: 'tasks.' + op, arguments: args }), headers)
      const msg = JSON.parse(response.body)
      if (fail) return assert(msg.error || msg.result?.isError)
      const text = msg.result.content[0].text
      assert(!text.includes(token) && !text.includes('exit /b'))
      return JSON.parse(text)
    }
    const job = { requestId: randomUUID(), kind: 'test', command: 'exit /b 7', maxRunMinutes: 1 }
    await tool('execute', { ...job, cwd: '..' }, true)
    const a = await tool('execute', job)
    assert.equal(a.status, 'awaitingApproval')
    assert.deepEqual(await tool('execute', job), a)
    await tool('execute', { ...job, command: 'exit /b 8' }, true)
    assert.equal((await tool('list')).length, 1)
    assert.equal((await tool('cancel', { taskId: a.taskId })).status, 'cancelled')
    const wait = async (taskId, status) => {
      for (let i = 0; i < 180; i++) {
        const row = await tool('status', { taskId })
        if (row.status === status) return row
        stage = 'poll-' + row.status
        if (!['starting','registered','awaitingApproval','waiting','running'].includes(row.status)) break
        await new Promise(resolve => setTimeout(resolve, 200))
      }
      throw Error('job deadline')
    }
    const denied = await tool('execute', { ...job, requestId: randomUUID(), command: 'exit /b 9' })
    writeFileSync(tag + '.ready', 'ready')
    await wait(denied.taskId, 'denied')
    const run = await tool('execute', { ...job, requestId: randomUUID() })
    assert.equal((await wait(run.taskId, 'finished')).exitCode, 7)
    assert.equal((await tool('history')).length, 3)
    const stats = await tool('resources')
    assert(!stats.rows && !stats.liveKeys && stats.physicalTotalBytes > 0)
  }
  stage = 'stdio'
  await relay(false)
  stage = 'outside'
  await relay(true)
  stage = 'passed'
} catch (error) {
  const pos = error.stack?.match(/capture\.mjs:(\d+)/)?.[1]
  if (pos) stage += '-line-' + pos
  process.exitCode = 1
} finally {
  writeFileSync(tag + '.txt', stage)
}
