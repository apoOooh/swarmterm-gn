/**
 * Shared set-up and input generators for the property-based `*.fuzz.test.ts`
 * suites (docs/decisions.md, 2026-12-23). They run in `npm test`.
 *
 * The normal run uses a fixed seed, so CI gives the same answer for the same
 * code. `FUZZ_RUNS=<n>` runs more inputs and picks a new seed each time;
 * `FUZZ_SEED=<n>` repeats a reported one. A failure prints seed and
 * counterexample.
 */
import * as fc from 'fast-check'
import { it } from 'vitest'

const DEFAULT_RUNS = 200
const DEFAULT_SEED = 20261223

function setting(name: string, min: number): number | undefined {
  const raw: unknown = import.meta.env[name]
  if (raw === undefined || raw === '') return undefined
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min) throw new Error(`${name} must be an integer of at least ${min}`)
  return value
}

const extraRuns = setting('FUZZ_RUNS', 1)
const seed = setting('FUZZ_SEED', -0x80000000) ?? (extraRuns === undefined ? DEFAULT_SEED : Date.now() | 0)

/** One property as one test. `cost` divides the run count of slow properties. */
export function fuzz<T>(name: string, property: fc.IProperty<T> | fc.IAsyncProperty<T>, cost = 1): void {
  const numRuns = Math.ceil((extraRuns ?? DEFAULT_RUNS) / cost)
  // The limit only catches a hang or a blow-up; it is no speed assertion.
  it(name, async () => { await fc.assert(property, { numRuns, seed }) }, extraRuns === undefined ? 30_000 : 600_000)
}

/** Fragments that terminal, clipboard and link parsers treat specially. */
const FRAGMENTS = [
  '\x1b', '\x1b[200~', '\x1b[201~', '\x1b[31m', '\x1b]52;c;', '\x1b]8;;', '\x1b\\', '\x07', '\x9b', '\x9b201~', '\x9d', '\x7f',
  '<ESC>', '\0', '\t', '\r\n', '\r', '\n', '\ufeff', '\u2028', '\u202e', '\u200d', '\ud800', '\udc00', '😀', 'e\u0301',
  ';', ':', '=', '?', '..', '/', '\\', '//', '://', '%', '"', "'", '(', ')', '@@', '--- ', '+++ ', '__proto__',
]

/** Arbitrary text mixed with control characters, cut-off escape sequences and lone surrogates. */
export const hostileText: fc.Arbitrary<string> = fc
  .array(fc.oneof(fc.constantFrom(...FRAGMENTS), fc.string({ unit: 'binary', maxLength: 8 }), fc.string({ maxLength: 8 })), { maxLength: 24 })
  .map((parts) => parts.join(''))

/** Any Unicode text that UTF-8 can carry (no lone surrogates). */
export const unicodeText = fc.string({ unit: 'binary', maxLength: 60 })

/** Any value `JSON.parse` can return, with text from `hostileText`. */
export const hostileJson: fc.Arbitrary<unknown> = fc.oneof(fc.jsonValue(), hostileText)

export function toBase64(bytes: Uint8Array): string {
  let raw = ''
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(raw)
}

/** Map-backed stand-in for the browser's local or session storage. */
export function memoryStorage(entries: Iterable<[string, string]> = []) {
  const items = new Map(entries)
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  }
}
