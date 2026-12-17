import { expect, mock, test } from 'claude-code/testing'
import { resetSent, statusUrl, usageQuery } from './register'

const ENV = { SWARMTERM_MCP_URL: 'http://127.0.0.1:4321/mcp', SWARMTERM_SESSION: 'tok' }
const FIVE = { kind: 'five_hour', percentUsed: 42.5, resetsAt: '2026-12-17T12:00:00Z' }
const SEVEN = { kind: 'seven_day', percentUsed: 7 }

test('maps the windows to the status query, ISO resets to epoch seconds', () => {
  expect(usageQuery([FIVE, SEVEN])).toBe('rl5=42.5&rl5r=1797508800&rl7=7')
  expect(usageQuery([{ kind: 'spend_limit', percentUsed: 5 }])).toBe('')
  expect(usageQuery([{ kind: 'five_hour', percentUsed: 120 }])).toBe('')
  expect(usageQuery([{ kind: 'five_hour', percentUsed: 3, resetsAt: 'garbage' }])).toBe('rl5=3')
})

test('only a loopback MCP URL is used', () => {
  expect(statusUrl(ENV.SWARMTERM_MCP_URL, 'rl5=1')).toBe('http://127.0.0.1:4321/status?rl5=1')
  expect(statusUrl('https://example.com/mcp', 'rl5=1')).toBeUndefined()
  expect(statusUrl('not a url', 'rl5=1')).toBeUndefined()
  expect(statusUrl('http://localhost:4321/mcp', 'rl5=1')).toBeUndefined()
  expect(statusUrl(undefined, 'rl5=1')).toBeUndefined()
})

test('a measurement with moved rate limits reaches /status with the bearer, once', async ($, on) => {
  resetSent()
  mock.env(on, ENV)
  const clock = mock.clock(on)
  const calls: { url: string; auth?: string }[] = []
  on('http.fetch', (_, e) => {
    calls.push({ url: e.url, auth: e.init?.headers?.Authorization })
    return { value: { status: 200, ok: true, headers: {}, text: '{}' } }
  })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  const base = { context: { window: 200000 }, rateLimits: [FIVE, SEVEN] }
  await $.session.measure({ ...base, changed: ['rateLimits'] } as never)
  await clock.settle()
  await $.session.measure({ ...base, changed: ['rateLimits'] } as never)
  await $.session.measure({ ...base, changed: ['context'] } as never)
  await clock.settle()
  expect(calls).toEqual([{ url: 'http://127.0.0.1:4321/status?rl5=42.5&rl5r=1797508800&rl7=7', auth: 'Bearer tok' }])
})

test('a failing Swarmterm never breaks the session', async ($, on) => {
  resetSent()
  mock.env(on, ENV)
  on('http.fetch', () => { throw new Error('refused') })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  const r = await $.session.measure({ context: { window: 1 }, rateLimits: [FIVE], changed: ['rateLimits'] } as never)
  expect(r.changed).toEqual(['rateLimits'])
})

test('no SWARMTERM env (pane not from Swarmterm) sends nothing', async ($, on) => {
  resetSent()
  mock.env(on, {})
  const clock = mock.clock(on)
  let fetched = 0
  on('http.fetch', () => { fetched++; return { value: { status: 200, ok: true, headers: {}, text: '' } } })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  await $.session.measure({ context: { window: 1 }, rateLimits: [FIVE], changed: ['rateLimits'] } as never)
  await clock.settle()
  expect(fetched).toBe(0)
})

test('the session start sends a reading the session already has', async ($, on) => {
  resetSent()
  mock.env(on, ENV)
  const clock = mock.clock(on)
  const urls: string[] = []
  on('http.fetch', (_, e) => { urls.push(e.url); return { value: { status: 200, ok: true, headers: {}, text: '' } } })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1 }, rateLimits: [SEVEN] } }) as never)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(urls).toEqual(['http://127.0.0.1:4321/status?rl7=7'])
})
