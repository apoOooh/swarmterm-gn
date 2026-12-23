import * as fc from 'fast-check'
import { describe, expect } from 'vitest'
import { fuzz, hostileJson, hostileText, memoryStorage } from '../../tests/fuzz'
import { collectLeaves } from './layout-tree'
import { isValidSessionId } from './resume-command'
import { fromSaved, MAX_SAVED_WORKSPACES, readSaved, SAVED_WORKSPACES_KEY, storeSaved, type SavedNode, type SavedWorkspace } from './saved-workspaces'
import { KNOWN_SHELLS } from './terminal-pref'

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e'
const label = fc.constantFrom('Reviewer', 'app', 'fix/links', 'Überprüfung')

const leaf: fc.Arbitrary<SavedNode> = fc.record({
  type: fc.constant('leaf' as const), agentId: fc.constantFrom('claude-code', 'codex'), shellId: fc.constantFrom(...KNOWN_SHELLS.map((s) => s.id)),
  cwd: fc.constantFrom('C:\\work', '/home/me'), accountId: label, poolId: label, launchMode: label, worktreeBranch: label, name: label,
  icon: fc.constantFrom('bot', '🚀'), color: fc.constant('#14b8a6'), headerTint: fc.constant(true),
  terminalId: fc.uuid(), sessionId: fc.constant(SESSION),
}, { requiredKeys: ['type', 'agentId', 'shellId', 'cwd', 'color'] })

const layout: fc.Arbitrary<SavedNode> = fc.letrec<{ node: SavedNode }>((tie) => ({
  node: fc.oneof({ maxDepth: 4 }, leaf, fc.record({
    type: fc.constant('split' as const), direction: fc.constantFrom('horizontal' as const, 'vertical' as const),
    sizes: fc.tuple(fc.integer({ min: 1, max: 99 }), fc.integer({ min: 1, max: 99 })), children: fc.tuple(tie('node'), tie('node')),
  })),
})).node

const workspace: fc.Arbitrary<SavedWorkspace> = fc.record({
  id: fc.uuid(), name: label, cwd: fc.constant('C:\\work'), layout, worktreeMode: fc.boolean(), updatedAt: fc.nat(),
  autoOpen: fc.nat(40), normalBuildPriority: fc.constant(true as const),
  accountSelections: fc.constant({ codex: { mode: 'fixed' as const, accountId: 'a1' }, 'claude-code': { mode: 'pool' as const, poolId: 'p1' } }),
}, { requiredKeys: ['id', 'name', 'cwd', 'layout', 'worktreeMode', 'updatedAt'] })

const workspaces = (max: number) => fc.uniqueArray(workspace, { maxLength: max, selector: (w) => w.id })

/** Replaces, drops or adds one value anywhere in a JSON tree. */
function damage(value: unknown, path: number[], key: string, junk: unknown): unknown {
  if (typeof value !== 'object' || value === null || path.length === 0) return junk
  const copy: Record<string, unknown> | unknown[] = Array.isArray(value) ? [...value] : { ...value }
  const keys = [...Object.keys(copy), key]
  const at = keys[path[0] % keys.length]
  const next = damage((copy as Record<string, unknown>)[at], path.slice(1), key, junk)
  // defineProperty, so `__proto__` becomes a plain key as in JSON.parse.
  Object.defineProperty(copy, at, { value: next, enumerable: true, configurable: true, writable: true })
  return copy
}
const damaged = fc.tuple(
  workspaces(30),
  fc.array(fc.tuple(fc.array(fc.nat(), { minLength: 1, maxLength: 9 }), fc.constantFrom('autoOpen', 'sessionId', '__proto__', 'extra'), hostileJson), { minLength: 1, maxLength: 5 }),
).map(([list, edits]) => edits.reduce<unknown>((value, [path, key, junk]) => damage(value, [1, ...path], key, junk), { version: 1, workspaces: list }))

const read = (raw: string): SavedWorkspace[] => readSaved(memoryStorage([[SAVED_WORKSPACES_KEY, raw]]))
const newestFirst = (list: SavedWorkspace[]): SavedWorkspace[] => [...list].sort((a, b) => b.updatedAt - a.updatedAt)

function checkUsable(list: SavedWorkspace[]): void {
  expect(new Set(list.map((w) => w.id)).size).toBe(list.length)
  const pinned = list.filter((w) => w.autoOpen !== undefined).length
  expect(list.length).toBeLessThanOrEqual(Math.max(pinned, MAX_SAVED_WORKSPACES))
  for (const saved of list) {
    let id = 0
    const opened = fromSaved(saved, () => `id${id++}`)
    for (const pane of collectLeaves(opened.layout)) {
      expect(pane.cwd?.trim()).toBeTruthy()
      expect(KNOWN_SHELLS.some((s) => s.id === pane.shellId)).toBe(true)
      // The id becomes part of a command line.
      if (pane.resumeSessionId !== undefined) expect(isValidSessionId(pane.agentId!, pane.resumeSessionId)).toBe(true)
    }
  }
}

describe('saved workspaces (fuzz)', () => {
  fuzz('stored workspaces come back complete', fc.property(workspaces(MAX_SAVED_WORKSPACES), (list) => {
    const storage = memoryStorage()
    storeSaved(storage, list)
    expect(readSaved(storage)).toEqual(newestFirst(list))
  }))

  fuzz('damaged data yields only usable workspaces and is stable once re-saved', fc.property(damaged, (value) => {
    const list = read(JSON.stringify(value))
    checkUsable(list)
    const again = memoryStorage()
    storeSaved(again, list)
    // Compared as text: JSON has no -0.
    expect(JSON.stringify(readSaved(again))).toBe(JSON.stringify(list))
  }))

  fuzz('one broken entry never costs the others', fc.property(
    workspaces(MAX_SAVED_WORKSPACES), fc.nat(),
    fc.oneof(hostileJson, fc.tuple(workspace, fc.constantFrom('id', 'name', 'cwd', 'layout', 'worktreeMode', 'updatedAt')).map(([w, key]) => ({ ...w, [key]: null }))),
    (list, at, broken) => {
      const entries: unknown[] = [...list]
      entries.splice(at % (list.length + 1), 0, broken)
      expect(read(JSON.stringify({ version: 1, workspaces: entries }))).toEqual(newestFirst(list))
    },
  ))

  fuzz('of two entries with one id the leading one counts', fc.property(
    fc.uniqueArray(workspace, { minLength: 1, maxLength: MAX_SAVED_WORKSPACES, selector: (w) => w.id }), workspace, fc.nat(),
    (list, other, at) => {
      const entries = [...list, { ...other, id: list[at % list.length].id }]
      expect(read(JSON.stringify({ version: 1, workspaces: entries }))).toEqual(newestFirst(list))
    },
  ))

  fuzz('text that is no saved list reads as empty', fc.property(
    fc.oneof(hostileText, hostileJson.map((v) => JSON.stringify(v)), fc.tuple(workspaces(3), fc.nat()).map(([list, cut]) => {
      const raw = JSON.stringify({ version: 1, workspaces: list })
      return raw.slice(0, cut % raw.length)
    })),
    (raw) => { expect(read(raw)).toEqual([]) },
  ))

  fuzz('nesting of any depth is refused or opened, never a crash', fc.property(fc.oneof(fc.integer({ min: 62, max: 67 }), fc.integer({ min: 0, max: 5000 })), (depth) => {
    const pane = '{"type":"leaf","agentId":"codex","shellId":"pwsh","cwd":"C:\\\\"}'
    const node = '{"type":"split","direction":"vertical","sizes":[1,1],"children":['.repeat(depth) + pane + `,${pane}]}`.repeat(depth)
    const list = read(`{"version":1,"workspaces":[{"id":"a","name":"a","cwd":"C:\\\\","worktreeMode":false,"updatedAt":1,"layout":${node}}]}`)
    checkUsable(list)
    if (depth <= 64) expect(collectLeaves(fromSaved(list[0], () => 'x').layout)).toHaveLength(depth + 1)
    else expect(list).toEqual([])
  }), 4)
})
