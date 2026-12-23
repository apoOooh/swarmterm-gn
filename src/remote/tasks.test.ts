import { beforeEach, expect, test, vi } from 'vitest'
import { clearTaskSample, readTasks } from './tasks'

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

function sample(key = 'private-pid', n = 1) {
  return {
    sampledAtMs: 42, running: n, waiting: 0, allocated: 2, truncated: n > 100, username: 'secret',
    liveKeys: Array.from({ length: n }, (_, i) => key + i),
    rows: Array.from({ length: n }, (_, i) => ({
      key: key + i, cwd: 'secret', command: 'secret', kind: 'test', urgent: false,
      cpus: 2, state: 'running', elapsedMs: 17,
    })),
  }
}
beforeEach(() => {
  clearTaskSample()
  invoke.mockReset()
})

test('dashboard projects only known fields and limits tickets per peer', async () => {
  invoke.mockResolvedValue(sample('private', 1024))
  const result = await readTasks()
  expect(JSON.stringify(result)).not.toMatch(/secret|private|cwd|command/)
  expect(result).toMatchObject({ tasks: { running: 1024, truncated: true } })
  expect('tasks' in result && result.tasks.rows.length).toBe(100)
  expect('tasks' in result && result.tasks.rows[0].ticket).toBe(1)
  await readTasks()
  expect(invoke).toHaveBeenCalledTimes(1)
  clearTaskSample()
  invoke.mockResolvedValue(sample('another'))
  expect(await readTasks()).toMatchObject({ tasks: { rows: [{ ticket: 1 }] } })
})

test('stale peer cannot expose its result or block future samples', async () => {
  let finish!: (value: unknown) => void
  invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const old = readTasks()
  clearTaskSample()
  expect(await readTasks()).toHaveProperty('error')
  finish(sample())
  expect(await old).toHaveProperty('error')
  invoke.mockRejectedValueOnce('cannot read C:/private/path')
  expect(JSON.stringify(await readTasks())).not.toContain('private')
  expect(invoke).toHaveBeenCalledTimes(2)
})

test('urgent arrival does not relabel a live job temporarily outside the first 100', async () => {
  vi.useFakeTimers()
  try {
    const original = sample('private', 100)
    const shifted = sample('private', 100)
    shifted.rows.pop()
    shifted.rows.unshift(sample('urgent').rows[0])
    shifted.liveKeys.unshift('urgent0')
    invoke.mockResolvedValueOnce(original).mockResolvedValueOnce(shifted).mockResolvedValueOnce(original)
    await readTasks()
    vi.advanceTimersByTime(3100)
    await readTasks()
    vi.advanceTimersByTime(3100)
    const restored = await readTasks()
    expect(invoke).toHaveBeenCalledTimes(3)
    expect('tasks' in restored && restored.tasks.rows[99].ticket).toBe(100)
  } finally {
    vi.useRealTimers()
  }
})
