import { expect, test } from 'vitest'
import rust from '../../src-tauri/src/remote_boot.rs?raw'
import client from '../../src-tauri/src/host_client/mod.rs?raw'
import { hostFailures, NATIVE_FAILURES, TakeoverError, takeoverFailure } from './boot-failure'

test.each(Object.entries(NATIVE_FAILURES))('the backend still answers "%s"', (text, failure) => {
  expect(rust).toContain(`"${text}"`)
  expect(takeoverFailure(text)).toBe(failure)
})

test.each(Object.keys(hostFailures))('recognizes only the exact native code %s', code => {
  expect(client.split('mod older_hosts_tests')[0] + rust.split('mod tests')[0]).toContain(`"${code}"`)
  expect(takeoverFailure(code)).toBe(code)
  expect(takeoverFailure(code + ' private details')).toBe('unexpected')
})

test('a typed failure keeps its code', () => {
  expect(takeoverFailure(new TakeoverError('generation'))).toBe('generation')
})

test.each([
  'Startup failed', 'lease in C:\\private', 'toString', undefined, new Error('Desktop lease unavailable'),
])('%s is not taken for a known cause', error => {
  expect(takeoverFailure(error)).toBe('unexpected')
})
