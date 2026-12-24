import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test, vi } from 'vitest'
import { RemotePanel } from './Panel'

const fixture = vi.hoisted(() => ({
  buttons: new Map<string, () => Promise<void>>(),
  secret: vi.fn(),
}))
vi.mock('@/tauri/remote', () => ({ remoteSecret: fixture.secret }))
vi.mock('./api', () => ({ clearPeerCatalogs: vi.fn() }))
vi.mock('@/components/ui/button', () => ({
  Button({ children, onClick }: { children: string; onClick: () => Promise<void> }) {
    fixture.buttons.set(children, onClick)
    return children
  },
}))
// Server rendering normally reads Zustand's initial snapshot on every render.
vi.mock('./desktop', async importOriginal => {
  const desktop = await importOriginal<typeof import('./desktop')>()
  return { ...desktop, useRemote: () => desktop.useRemote.getState() }
})

test('panel retries failed credential deletion before allowing enable', async () => {
  const { disable } = await import('./desktop')
  fixture.secret.mockRejectedValueOnce(Error('busy')).mockResolvedValueOnce('')
  await disable()
  expect(renderToStaticMarkup(createElement(RemotePanel))).toContain('Credentials may remain')
  expect(fixture.buttons.has('Enable remote control')).toBe(false)
  await fixture.buttons.get('Retry credential removal')!()
  fixture.buttons.clear()
  expect(renderToStaticMarkup(createElement(RemotePanel))).toContain('Enable remote control')
  expect(fixture.buttons.has('Retry credential removal')).toBe(false)
  expect(fixture.secret.mock.calls).toEqual([[''], ['']])
})
