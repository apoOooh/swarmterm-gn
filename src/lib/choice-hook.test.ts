import { describe, expect, it } from 'vitest'
import { nextChoice, nextRequest } from './choice-hook'

const shape = [{ options: 2, multiSelect: false }]

describe('nextRequest', () => {
  it('outlives every other edge except the end of the session', () => {
    expect(nextRequest(undefined, 'blocked', 5)).toBe(5)
    expect(nextRequest(5, 'blocked', 9)).toBe(9)
    // PostToolUse of a parallel tool, before the dialog is drawn.
    for (const signal of ['working', 'idle'] as const) expect(nextRequest(5, signal, 9)).toBe(5)
    expect(nextRequest(5, 'forget', 9)).toBeUndefined()
  })
})

describe('nextChoice', () => {
  it('opens on a blocked edge with a shape', () => {
    expect(nextChoice(undefined, 'blocked', shape)).toEqual(shape)
  })
  it('keeps the shape across edges that carry none (Notification, background PostToolUse)', () => {
    for (const s of ['blocked', 'working', 'idle'] as const) expect(nextChoice(shape, s, undefined)).toBe(shape)
  })
  it('ends on another permission request (empty list) and on forget', () => {
    expect(nextChoice(shape, 'blocked', [])).toBeUndefined()
    expect(nextChoice(shape, 'forget', undefined)).toBeUndefined()
  })
  it('a new dialog replaces the old shape', () => {
    const next = [{ options: 3, multiSelect: false }]
    expect(nextChoice(shape, 'blocked', next)).toBe(next)
  })
})
