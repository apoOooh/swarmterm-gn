import { expect, test } from 'vitest'
import { setupNumber } from './setup'

test('pairing numbers represent the unsigned first 32 bits of the UTF-8 digest, including leading zeroes', async () => {
  expect(await setupNumber('9'.repeat(64))).toBe('01151 27808')
  expect(await setupNumber('a'.repeat(64))).toBe('42928 91902')
})

test.each(['', 'abc', 'G'.repeat(64)])('rejects malformed pairing material', async (value) => {
  await expect(setupNumber(value)).rejects.toThrow('Invalid pairing code')
})
