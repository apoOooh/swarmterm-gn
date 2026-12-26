import { expect, test } from 'vitest'
import rust from '../../src-tauri/src/remote_boot.rs?raw'
import { NATIVE_FAILURES, TakeoverError, takeoverFailure } from './boot-failure'

test.each(Object.entries(NATIVE_FAILURES))('the backend still answers "%s"', (text, failure) => {
  expect(rust).toContain(`"${text}"`)
  expect(takeoverFailure(text)).toBe(failure)
})

test('a typed failure keeps its code', () => {
  expect(takeoverFailure(new TakeoverError('generation'))).toBe('generation')
})

test.each([
  'Startup failed', 'lease in C:\\private', 'toString', undefined, new Error('Desktop lease unavailable'),
])('%s is not taken for a known cause', error => {
  expect(takeoverFailure(error)).toBe('unexpected')
})
