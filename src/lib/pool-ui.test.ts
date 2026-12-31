import { describe, expect, it } from 'vitest'
import type { AccountPool } from '@/tauri/accounts'
import type { MemberInput } from './account-pool'
import { initialRotation, type PoolRotation } from './pool-rotation'
import { menuNextTarget, noTargetReason, noTargetText, phaseChip, phaseLabel, poolAccountLabel, poolMenuModel, resumeTime, usageCompact } from './pool-ui'

const NOW = new Date(2026, 11, 11, 10, 0).getTime()
const rot = (patch: Partial<PoolRotation> = {}): PoolRotation => ({ ...initialRotation('p1', null, NOW), ...patch })

describe('phase texts', () => {
  it('labels every phase, none for idle', () => {
    expect(phaseLabel('idle', undefined, NOW)).toBeUndefined()
    expect(phaseLabel('preparing', undefined, NOW)).toBe('Preparing')
    expect(phaseLabel('waiting-idle', undefined, NOW)).toBe('Waiting for idle')
    expect(phaseLabel('switching', undefined, NOW)).toBe('Switching')
    expect(phaseLabel('waiting-reset', undefined, NOW)).toBe('Waiting for reset')
    expect(phaseLabel('waiting-reset', new Date(2026, 11, 11, 14, 5).getTime(), NOW)).toBe('Resumes 14:05')
  })
  it('adds the weekday for a reset on another day', () => {
    expect(resumeTime(new Date(2026, 11, 14, 9, 0).getTime(), NOW)).toBe('Mon 09:00')
  })
  it('shows Paused until a move has committed and distinguishes notify-only waits', () => {
    expect(phaseChip(undefined, NOW)).toBeUndefined()
    expect(phaseChip(rot(), NOW)).toBeUndefined()
    expect(phaseChip(rot({ paused: true }), NOW)?.label).toBe('Paused')
    expect(phaseChip(rot({ phase: 'preparing' }), NOW)?.tone).toBe('amber')
    expect(phaseChip(rot({ phase: 'waiting-idle', paused: true }), NOW)).toMatchObject({ label: 'Paused', tone: 'muted' })
    expect(phaseChip(rot({ phase: 'waiting-reset', waitMode: 'notify', resumeAt: NOW }), NOW)?.label).toMatch(/^Notify /)
    expect(phaseChip(rot({ phase: 'switching' }), NOW)?.tone).toBe('primary')
    expect(phaseChip(rot({ phase: 'waiting-reset', waitMode: 'notify' }), NOW)).toMatchObject({ tone: 'muted' })
  })
  it('names the hold of a waiting-idle switch', () => {
    const w = rot({ phase: 'waiting-idle' })
    expect(phaseChip(w, NOW, { hold: 'subagents', subagents: 2 })).toMatchObject({ label: 'Waiting: 2 subagents', tone: 'amber' })
    expect(phaseChip(w, NOW, { hold: 'draft', subagents: 0 })?.title).toContain('unsent text')
  })

  it('counts down to the limited bound for agent-state holds only', () => {
    const w = rot({ phase: 'waiting-idle' })
    const chip = phaseChip(w, NOW, { hold: 'agent-working', subagents: 0, forcedAt: NOW + 11 * 60_000 + 1 })
    expect(chip?.label).toBe('Waiting: agent working · recheck in 12 min')
    expect(chip?.title).toContain('empty message field')
    expect(phaseChip(w, NOW, { hold: 'agent-blocked', subagents: 0, forcedAt: NOW - 1 })?.label).toBe('Waiting: agent waits for you · recheck now')
    expect(phaseChip(w, NOW, { hold: 'draft', subagents: 0, forcedAt: NOW + 60_000 })?.label).toBe('Waiting: draft in input')
    expect(phaseChip(w, NOW, { hold: 'agent-working', subagents: 0 })?.label).toBe('Waiting: agent working')
    expect(phaseChip(w, NOW, { hold: 'hidden', subagents: 0 })?.label).toBe('Waiting: pane hidden')
    expect(phaseChip(w, NOW, { hold: null, subagents: 0 })?.label).toBe('Waiting for idle')
    expect(phaseChip(rot({ phase: 'preparing' }), NOW, { hold: 'draft', subagents: 0 })?.label).toBe('Preparing')
  })
  it('shows a full pool between cycles, after Paused (SWA-119)', () => {
    const stuck = { cycleKey: 'k', earliestFree: new Date(2026, 11, 11, 18, 30).getTime() }
    expect(phaseChip(rot({ stuck }), NOW)).toMatchObject({ label: 'No free account', tone: 'amber' })
    expect(phaseChip(rot({ stuck }), NOW)?.title).toContain('Next free: 18:30')
    expect(phaseChip(rot({ stuck: { cycleKey: 'k' } }), NOW)?.title).not.toContain('Next free')
    expect(phaseChip(rot({ stuck, paused: true }), NOW)?.label).toBe('Paused')
    expect(phaseChip(rot({ stuck, phase: 'preparing' }), NOW)?.label).toBe('Preparing')
  })
  it('joins pool and account', () => {
    expect(poolAccountLabel('Work', 'Private')).toBe('Work › Private')
    expect(poolAccountLabel(undefined, 'Private')).toBe('Private')
  })
})

describe('usageCompact', () => {
  it('shows live windows only', () => {
    const later = NOW / 1000 + 3600
    expect(usageCompact(undefined, NOW)).toBeUndefined()
    expect(usageCompact({ fiveHour: { pct: 71.6, resetsAt: later }, sevenDay: { pct: 40, resetsAt: later }, at: NOW }, NOW)).toBe('5h 72% · 7d 40%')
    expect(usageCompact({ fiveHour: { pct: 90, resetsAt: NOW / 1000 - 1 }, sevenDay: { pct: 40 }, at: NOW }, NOW)).toBe('7d 40%')
    expect(usageCompact({ fiveHour: { pct: 90, resetsAt: NOW / 1000 - 1 }, at: NOW }, NOW)).toBeUndefined()
  })
})

describe('menuNextTarget', () => {
  const A = 'a', B = 'b'
  const pool: AccountPool = { id: 'p1', name: 'Work', provider: 'claude-code', members: [null, A, B], threshold: 90, whenExhausted: 'resume' }
  const free: MemberInput = { status: 'connected', usage: { fiveHour: { pct: 10 }, sevenDay: { pct: 10 }, at: NOW } }
  const lookup = (): MemberInput => free
  it('prefers the chosen target, else the next member not skipped', () => {
    expect(menuNextTarget(pool, null, rot({ target: B }), lookup, NOW)).toBe(B)
    expect(menuNextTarget(pool, null, rot(), lookup, NOW)).toBe(A)
    expect(menuNextTarget(pool, null, rot({ skipped: [A] }), lookup, NOW)).toBe(B)
    expect(menuNextTarget(pool, null, rot({ skipped: [A], leftAccounts: [B] }), lookup, NOW)).toBeUndefined()
  })
})

describe('noTargetReason (SWA-119)', () => {
  const B = 'b'
  const pool: AccountPool = { id: 'p1', name: 'Work', provider: 'claude-code', members: [null, B], threshold: 50, whenExhausted: 'resume' }
  const resetAt = new Date(2026, 11, 11, 15, 0).getTime()
  const free: MemberInput = { status: 'connected', usage: { fiveHour: { pct: 10 }, sevenDay: { pct: 10 }, at: NOW } }
  const full: MemberInput = { status: 'connected', usage: { fiveHour: { pct: 80, resetsAt: resetAt / 1000 }, at: NOW } }
  const name = (m: string | null) => m ?? 'Default'
  it('is undefined while a target exists', () => {
    expect(noTargetReason(pool, null, rot(), () => free, NOW)).toBeUndefined()
  })
  it('names a one-account pool', () => {
    expect(noTargetReason({ ...pool, members: [null] }, null, rot(), () => free, NOW)).toEqual({ kind: 'alone' })
  })
  it('names the account the pane just left, with its reset', () => {
    const r = noTargetReason(pool, null, rot({ leftAccounts: [B] }), (m) => (m === B ? full : free), NOW)
    expect(r).toEqual({ kind: 'left', member: B, until: resetAt })
    expect(noTargetText(r!, name, NOW)).toBe('b just left, skipped until 15:00')
  })
  it('names a member skipped this cycle', () => {
    const r = noTargetReason(pool, null, rot({ skipped: [B] }), () => free, NOW)
    expect(r).toEqual({ kind: 'skipped', member: B })
    expect(noTargetText(r!, name, NOW)).toBe('b skipped this cycle')
  })
  it('says every other member is full, with the earliest free time', () => {
    const r = noTargetReason(pool, null, rot(), () => full, NOW)
    expect(r).toEqual({ kind: 'full', until: resetAt })
    expect(noTargetText(r!, name, NOW)).toBe('no other account free until 15:00')
    expect(noTargetText({ kind: 'full' }, name, NOW)).toBe('no other account free')
  })
})

describe('poolMenuModel', () => {
  it('offers only pool picks to an unpooled pane', () => {
    const m = poolMenuModel(undefined, undefined, false)
    expect(m.pick).toEqual({ visible: true, enabled: true })
    expect([m.leave, m.switchNow, m.skip, m.pause, m.cancelWait].some(a => a.visible)).toBe(false)
  })
  it('locks picks and rotation items but still lets the pane leave', () => {
    const m = poolMenuModel(rot(), undefined, true)
    expect(m.pick.enabled).toBe(false)
    expect(m.leave).toEqual({ visible: true, enabled: true })
    expect(m.switchNow.visible || m.skip.visible || m.pause.visible).toBe(false)
  })
  it('shows switch/skip before the switch, cancel wait while waiting', () => {
    const idle = poolMenuModel(rot(), undefined, false)
    expect(idle.switchNow).toEqual({ visible: true, enabled: true })
    expect(idle.skip).toEqual({ visible: true, enabled: true })
    expect(idle.pause.mode).toBe('pause')
    expect(idle.cancelWait.visible).toBe(false)
    const switching = poolMenuModel(rot({ phase: 'switching' }), { source: 'pool' }, false)
    expect(switching.switchNow.visible || switching.skip.visible).toBe(false)
    const waiting = poolMenuModel(rot({ phase: 'waiting-reset' }), undefined, false)
    expect(waiting.cancelWait).toEqual({ visible: true, enabled: true })
    expect(waiting.switchNow.visible).toBe(false)
  })
  it('hides switch now once the switch is queued; skip stays', () => {
    // waiting-idle: the switch is already queued; the pending-switch pill's
    // own "Switch now" waives its holds, a second item here would do nothing.
    const m = poolMenuModel(rot({ phase: 'waiting-idle', target: 'b' }), { source: 'pool' }, false)
    expect(m.switchNow.visible).toBe(false)
    expect(m.skip).toEqual({ visible: true, enabled: true })
  })
  it('hides switch now while paused and offers resume', () => {
    const m = poolMenuModel(rot({ paused: true }), undefined, false)
    expect(m.switchNow.visible).toBe(false)
    expect(m.pause.mode).toBe('resume')
    expect(m.skip.visible).toBe(true)
  })
  it('offers no move while the conversation of a reattached pane is unproven', () => {
    const m = poolMenuModel(rot(), undefined, false, true, false)
    expect(m.switchNow).toEqual({ visible: true, enabled: false })
    expect(m.skip).toEqual({ visible: true, enabled: false })
    expect(m.leave.enabled && m.pause.enabled).toBe(true)
  })
  it('disables switch/skip without a next account or with a user pick queued', () => {
    expect(poolMenuModel(rot(), undefined, false, false).switchNow.enabled).toBe(false)
    const m = poolMenuModel(rot({ phase: 'waiting-idle' }), { source: 'user' }, false)
    expect(m.skip.enabled).toBe(false)
    expect(poolMenuModel(rot({ phase: 'preparing' }), { source: 'user' }, false).switchNow.enabled).toBe(false)
  })
})
