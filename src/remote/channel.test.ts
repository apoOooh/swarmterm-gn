import { test, expect } from 'vitest'
import { channel, importSecret, random } from './channel'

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

test('native pages retain distinct duplicate keys and an independent older cursor over the channel', async () => {
  const secret = await importSecret(random()), a = random(), b = random()
  const pc = await channel(secret, a, b, true)
  const phone = await channel(secret, a, b, false)
  const page = {
    messages: ['a', 'b'].map(c => ({ role: 'assistant', text: 'again', key: c.repeat(64) })),
    found: true, truncated: false, older: 'c'.repeat(64),
  }
  expect(await phone.open(await pc.seal(page))).toEqual(page)
})
