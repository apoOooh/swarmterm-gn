import { beforeEach, expect, test, vi } from 'vitest'

const native = vi.hoisted(() => ({
  state: undefined as unknown,
  answers: [] as { text: string; headers: unknown; body: Uint8Array }[],
  calls: [] as [string, unknown][],
  refuse: false,
  online: true,
  pushes: [] as string[],
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (command: string, args: unknown, options?: { headers: unknown }) => {
    if (command === 'admin_state') {
      if (!native.state) throw 'Not available in this edition.'
      return native.state
    }
    if (command === 'admin_answer') {
      const body = args as Uint8Array
      native.answers.push({ text: new TextDecoder().decode(body), headers: options?.headers, body })
    } else native.calls.push([command, args])
    if (native.refuse) throw 'no'
  },
}))
vi.mock('./desktop', async original => ({
  ...await original<typeof import('./desktop')>(),
  notifyPhone: (kind: string) => native.online && !!native.pushes.push(kind),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }))
import type { AdminSnapshot } from '@/tauri/admin'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import registry from '@/lib/terminal-registry.ts?raw'
import { keepsFocus } from '@/lib/terminal-focus'
import { AdminReview } from './AdminReview'
import { adminReply, adminView, clearAdmin, refreshAdmin, useAdmin } from './admin'
import { MAX_PASSWORD_BYTES, outcomeText, passwordProblem, problemText } from './admin-text'

const password = ' pässword with ✓ '
const request = {
  id: 'request-id', ticket: 'ticket-1', label: 'box', target: 'someone@box', fingerprint: 'SHA256:x',
  reason: 'install', pane: 'gone', idleMinutes: 120, attempts: 3, problem: null,
}
const snapshot = (extra: Partial<AdminSnapshot> = {}): AdminSnapshot => ({
  locked: false, enabled: true, servers: [], request: null, session: null, outcome: null, ...extra,
})
const set = (extra?: Partial<AdminSnapshot>) => useAdmin.setState({ admin: snapshot(extra) })
const on = () => true
const answer = (handle?: string, text: string | undefined = password) =>
  ({ id: 'q', op: 'admin.answer' as const, admin: { handle: handle!, password: text } })

beforeEach(() => {
  native.answers = []
  native.calls = []
  native.refuse = false
  clearAdmin()
  set({ request })
})

test('passwords keep spaces and any letters but never line breaks or control characters', () => {
  for (const ok of ['x', password, 'a"\'\\$`!%', 'é'.repeat(MAX_PASSWORD_BYTES / 2)]) expect(passwordProblem(ok)).toBeUndefined()
  for (const bad of ['', 'a\nb', 'a\r', 'a\tb', '\0', '\x7f', '\x85', '\u2028', '\ud800', 'é'.repeat(126)])
    expect(passwordProblem(bad)).toBeTruthy()
})

test('a new request is pushed once, and later if the gateway was away', async () => {
  native.state = snapshot({ request: { ...request, id: 'push-1' } })
  native.online = false
  await refreshAdmin()
  expect(native.pushes).toEqual([])
  native.online = true
  await refreshAdmin()
  await refreshAdmin()
  expect(native.pushes).toEqual(['admin'])
  native.state = snapshot({ request: { ...request, id: 'push-2' } })
  await refreshAdmin()
  expect(native.pushes).toEqual(['admin', 'admin'])
})

test('the phone sees no native IDs, and an answer uses its handle up', async () => {
  const view = adminView()!
  expect(view.request).toMatchObject({ label: 'box', target: 'someone@box', reason: 'install', pane: 'Closed pane' })
  expect(JSON.stringify(view)).not.toMatch(/request-id|ticket-1/)
  expect(adminView()).toEqual(view)
  const q = answer(view.request!.handle)
  expect(await adminReply(q, on)).toEqual({ id: 'q' })
  expect(q.admin.password).toBeUndefined()
  expect(native.answers).toHaveLength(1)
  expect(native.answers[0].text).toBe(password)
  expect(native.answers[0].headers).toEqual({ 'x-admin-request': 'request-id', 'x-admin-ticket': 'ticket-1' })
  // Wiped once Tauri has it.
  expect(native.answers[0].body.every(b => b === 0)).toBe(true)
  expect((await adminReply(answer(view.request!.handle), on)).delivery).toBe('unsent')
  expect(adminView()!.request!.handle).toBeUndefined()
  set({ request: { ...request, ticket: 'ticket-2', attempts: 2, problem: 'wrong' } })
  const next = adminView()!.request!
  expect(next.handle).not.toBe(view.request!.handle)
  expect(next.problem).toBe(problemText('wrong'))
  expect(native.answers).toHaveLength(1)
})

test('handles end with their connection, request and session', async () => {
  const { handle } = adminView()!.request!
  clearAdmin()
  expect((await adminReply(answer(handle), on)).error).toBeTruthy()
  const fresh = adminView()!.request!.handle
  expect(fresh).not.toBe(handle)
  expect((await adminReply(answer(fresh), () => false)).error).toBeTruthy()
  set({ request: { ...request, id: 'other' } })
  adminView()
  expect((await adminReply(answer(fresh), on)).error).toBeTruthy()
  set()
  adminView()
  expect((await adminReply(answer(undefined), on)).error).toBeTruthy()
  useAdmin.setState({ admin: { ...snapshot({ request }), enabled: false } })
  expect(adminView()).toBeUndefined()
  expect(native.answers).toHaveLength(0)
})

test('malformed answers are refused without repeating their content', async () => {
  const handle = adminView()!.request!.handle!
  for (const q of [
    answer(handle, 'a\nb'), answer(handle, ''), { ...answer(handle), admin: { handle } },
    { ...answer(handle), text: 'x' }, { ...answer(handle), admin: { handle, password, more: 1 } },
    { ...answer(handle), op: 'admin.deny' as const }, { ...answer(handle), op: 'admin.end' as const },
  ]) {
    const reply = await adminReply(q as never, on)
    expect(reply.error).toBeTruthy()
    expect(JSON.stringify(reply)).not.toContain('pässword')
  }
  expect(native.answers).toHaveLength(0)
  // None of them used the handle up. A refusal by Rust brings a fresh one.
  native.refuse = true
  expect((await adminReply(answer(handle), on)).delivery).toBe('unsent')
  const next = adminView()!.request!.handle
  expect(next).toBeTruthy()
  expect(next).not.toBe(handle)
})

test('deny and end address exactly what was shown', async () => {
  const { handle } = adminView()!.request!
  expect(await adminReply({ id: 'q', op: 'admin.deny', admin: { handle: handle! } }, on)).toEqual({ id: 'q' })
  expect((await adminReply({ id: 'q', op: 'admin.deny', admin: { handle: handle! } }, on)).error).toBeTruthy()
  set({ session: { id: 's', label: 'box', target: 't', pane: 'gone', idleMinutes: 5, openedMs: 1, jobs: 2, ending: false } })
  const session = adminView()!.session!
  expect(session).toMatchObject({ jobs: 2, label: 'box' })
  expect((await adminReply({ id: 'q', op: 'admin.end', admin: { handle: handle! } }, on)).error).toBeTruthy()
  expect(await adminReply({ id: 'q', op: 'admin.end', admin: { handle: session.handle } }, on)).toEqual({ id: 'q' })
  expect(native.calls).toEqual([['admin_deny', { request: 'request-id' }], ['admin_end', { session: 's' }]])
})

test('an edition without the feature is the same as switched off', async () => {
  native.state = undefined
  await refreshAdmin()
  expect(adminView()).toBeUndefined()
  native.state = snapshot({ outcome: { id: 'o', label: 'box', code: 'expired' } })
  await refreshAdmin()
  expect(adminView()!.outcome!.text).toBe(outcomeText('box', 'expired'))
})

test('the password field on the PC keeps the keyboard and is never covered', () => {
  // The server render uses the initial state of a store.
  Object.assign(useAdmin.getInitialState(), { admin: snapshot({ request }) })
  const card = renderToStaticMarkup(createElement(AdminReview)).match(/<aside[^>]*>/)![0]
  expect(card).toContain('data-keeps-focus')
  expect(card).toContain('data-covers-webview')
  const asked: string[] = []
  expect(keepsFocus({ closest: (s: string) => (asked.push(s), {}) } as never)).toBe(true)
  expect(asked).toEqual(['[data-keeps-focus] input'])
  expect(keepsFocus({ closest: () => null })).toBe(false)
  expect(keepsFocus(null)).toBe(false)
  // The registry cannot be built without a DOM (terminal-registry-unicode.test.ts).
  const source = registry.replaceAll('\r\n', '\n')
  const body = source.slice(source.indexOf('export function focusTerminal('))
  expect(body.slice(0, body.indexOf('term.focus()'))).toMatch(/\n  if \(.*keepsFocus\(document\.activeElement\)\) return\n/)
})
