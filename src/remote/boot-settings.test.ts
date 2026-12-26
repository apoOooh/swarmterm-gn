import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test, vi } from 'vitest'
import { manageBoot, type BootStatus } from '@/tauri/remote-boot'
import { BootControls, useBootSettings } from './BootSettings'

vi.mock('@/tauri/remote-boot', () => ({ manageBoot: vi.fn() }))
const manage = vi.mocked(manageBoot)
const off = { installed: false, enabled: false, running: false, ready: null, message: 'Off by default' }
const partial = { ...off, installed: true, message: 'Setup incomplete' }

test('opening before-sign-in settings reads status only and serializes changes during refresh', async () => {
  manage.mockResolvedValueOnce(off)
  const { run } = useBootSettings.getState()
  await run('status')
  expect(manage.mock.calls).toEqual([['status']])
  manage.mockRejectedValueOnce('Administrator approval declined.').mockResolvedValueOnce(partial)
  await Promise.all([run('enable'), run('check')])
  expect(manage.mock.calls).toEqual([['status'], ['enable'], ['status']])
  expect(useBootSettings.getState()).toMatchObject({
    status: partial, error: 'Administrator approval declined.', busy: null,
  })
})

test('before-sign-in changes require confirmation and unpairing still allows partial cleanup', () => {
  const view = (paired: boolean, status: BootStatus = off, confirm: 'enable' | 'disable' | null = null, blocked = false) =>
    renderToStaticMarkup(createElement(BootControls, {
      paired, blocked, status, busy: null, error: '', confirm, ask: vi.fn(), run: vi.fn(),
    }))
  expect(view(true)).toContain('Enable before sign-in')
  expect(view(true)).not.toContain('Confirm enable')
  expect(view(true, off, 'enable')).toContain('Confirm enable')
  expect(view(true, off, 'enable')).toContain('administrator')
  expect(view(true, off, 'enable')).toContain('phone you trust with administrator access')
  expect(view(false, off, 'enable')).not.toContain('Confirm enable')
  expect(view(false, partial)).toContain('Disable before sign-in')
  expect(view(true, partial)).toContain('Repair before sign-in')
  expect(view(true, partial)).not.toContain('Check readiness')
  expect(view(false, partial)).not.toContain('Confirm disable')
  expect(view(false, partial, 'disable')).toContain('Confirm disable')
  const running = view(false, { ...partial, enabled: true, running: true, ready: false, message: 'Pair a phone.' })
  const checked = view(true, { ...partial, enabled: true, running: true, ready: true })
  expect(checked).toContain('Local checks passed')
  expect(checked).toContain('phone delivery or provider authentication')
  expect(running).toContain('Running')
  expect(running).toContain('Check readiness')
  expect(running).toContain('Not ready')
  expect(running).toContain('Disable before sign-in')
  expect(running).not.toContain('Enable before sign-in')
  for (const status of [off, partial, { ...partial, enabled: true }]) {
    const locked = view(true, status, null, true)
    expect(locked).toContain('administrator policy')
    expect(locked).toContain('Refresh status')
    expect(locked).not.toMatch(/Enable before sign-in|Repair before sign-in|Check readiness/)
    expect(view(true, status, 'enable', true)).not.toContain('Confirm enable')
    if (status.installed) {
      expect(locked).toContain('Disable before sign-in')
      expect(view(false, status, 'disable', true)).toContain('Confirm disable')
    }
  }
})
