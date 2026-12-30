// Exercise the real relay without starting Claude or loading its CLI SDK.
import { beforeEach, expect, it, vi } from 'vitest'
import { register, resetSent } from '../resources/claude-mod/hooks/register.ts'

const hooks = {}
register((name, fn) => { hooks[name] = fn })
const limits = percentUsed => [{ kind: 'five_hour', percentUsed }]
function relay(fetch) {
  const api = {
    env: { get: key => key === 'SWARMTERM_SESSION' ? 'test' : 'http://127.0.0.1:1234/mcp' },
    http: { fetch },
  }
  return {
    measure: pct => hooks['session.measure'](api, { changed: ['rateLimits'], rateLimits: limits(pct) }, e => e),
    start: usage => hooks['session.start']({ ...api, session: { usage } }, {}, e => e),
  }
}

beforeEach(resetSent)

it('delivers changes in observation order, even while the first response is pending', async () => {
  let complete
  const first = new Promise(resolve => { complete = resolve })
  const fetch = vi.fn().mockReturnValueOnce(first).mockResolvedValue({ ok: true })
  const { measure } = relay(fetch)
  measure(10)
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
  measure(98)
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(fetch).toHaveBeenCalledTimes(1)
  complete({ ok: true })
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
  expect(fetch.mock.calls.map(([url]) => new URL(url).search)).toEqual(['?rl5=10', '?rl5=98'])
})

it('discards a delayed startup snapshot after a newer measurement', async () => {
  let complete
  const initial = new Promise(resolve => { complete = resolve })
  const fetch = vi.fn().mockResolvedValue({ ok: true })
  const { start, measure } = relay(fetch)
  await start(() => initial)
  measure(95)
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
  complete({ rateLimits: limits(13) })
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(fetch.mock.calls[0][0]).toContain('rl5=95')
})

it('eventually republishes an unchanged value after a possible provider correction', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
  try {
    const fetch = vi.fn().mockResolvedValue({ ok: true })
    const { measure } = relay(fetch)
    measure(95)
    await new Promise(resolve => setTimeout(resolve, 0))
    measure(95)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(fetch).toHaveBeenCalledTimes(1)
    clock.mockReturnValue(3000)
    measure(95)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(fetch).toHaveBeenCalledTimes(2)
  } finally { clock.mockRestore() }
})
