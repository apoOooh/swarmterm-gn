import { test, expect } from 'vitest'
import { channel, importSecret, random } from './channel'
import { paginate } from './protocol'

test('phone and desktop exchange encrypted data and reject replay, reflection, wrong key and old sessions', async () => {
  const secret = await importSecret(random()),
    a = random(),
    b = random()
  const pc = await channel(secret, a, b, true)
  const phone = await channel(secret, a, b, false)
  const frame = await pc.seal({ text: 'hello, 世界' })
  expect(await phone.open(frame)).toEqual({ text: 'hello, 世界' })
  await expect(phone.open(frame)).rejects.toThrow()
  for (const receiver of [
    await channel(secret, a, b, true),
    await channel(secret, random(), b, false),
    await channel(await importSecret(random()), a, b, false),
  ]) {
    await expect(receiver.open(frame)).rejects.toThrow()
  }
  expect(await pc.open(await phone.seal('done'))).toBe('done')
})
test('history pagination preserves repeated messages and detects invalid cursors', async () => {
  const source = {
    messages: Array.from({ length: 75 }, () => ({ role: 'assistant' as const, text: 'done' })),
    truncated: true,
    found: true,
  }
  const latest = await paginate(source)
  const older = await paginate(source, latest.older)
  expect(latest.messages.length).toBe(60)
  expect(older.messages.length).toBe(15)
  expect(new Set([...latest.messages, ...older.messages].map((m) => m.key)).size).toBe(75)
  await expect(paginate(source, 'stale')).rejects.toThrow()
})
