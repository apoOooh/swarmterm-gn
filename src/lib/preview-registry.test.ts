import { beforeEach, describe, expect, it, vi } from 'vitest'

const bridge = vi.hoisted(() => ({
  calls: [] as string[],
  pending: [] as Array<{ resolve: () => void; reject: (e: Error) => void }>
}))

vi.mock('@/tauri/preview', () => {
  const call =
    (name: string) =>
    (id: string, ...args: unknown[]): Promise<void> => {
      bridge.calls.push([name, id, ...args.map((a) => JSON.stringify(a))].join(' '))
      return new Promise((resolve, reject) => bridge.pending.push({ resolve, reject }))
    }
  return {
    previewOpen: call('open'),
    previewNavigate: call('navigate'),
    previewReload: call('reload'),
    previewBack: call('back'),
    previewForward: call('forward'),
    previewSetBounds: call('bounds'),
    previewSetVisible: call('visible'),
    previewClose: call('close'),
    onPreviewState: vi.fn(),
    onPreviewPopup: vi.fn(),
    onPreviewClosed: vi.fn()
  }
})

import { closePreview, openPreview, setPreviewVisible, syncPreviewBounds } from './preview-registry'

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0))
const names = (): string[] => bridge.calls.map((c) => c.split(' ').slice(0, 2).join(' '))

/** Acknowledge every call until the queue is empty. */
async function drain(): Promise<void> {
  await settle()
  while (bridge.pending.length) {
    bridge.pending.shift()!.resolve()
    await settle()
  }
}

describe('preview-registry call order', () => {
  beforeEach(async () => {
    await drain()
    bridge.calls.length = 0
  })

  it('holds later calls back until the open is acknowledged', async () => {
    openPreview('a', 'http://a/')
    syncPreviewBounds('a', { x: 1, y: 2, width: 30, height: 40 })
    setPreviewVisible('a', true)
    closePreview('a')
    await settle()
    expect(names()).toEqual(['open a'])
    await drain()
    expect(names()).toEqual(['open a', 'bounds a', 'visible a', 'close a'])
  })

  it('goes on after a refused call', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    openPreview('b', 'http://b/')
    setPreviewVisible('b', true)
    await settle()
    bridge.pending.shift()!.reject(new Error('locked by policy'))
    await drain()
    expect(names()).toEqual(['open b', 'visible b'])
    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
  })

  it('sends the bounds again for a preview that was closed and reopened', async () => {
    const rect = { x: 1, y: 2, width: 30, height: 40 }
    openPreview('c', 'http://c/')
    syncPreviewBounds('c', rect)
    syncPreviewBounds('c', rect)
    closePreview('c')
    openPreview('c', 'http://c/')
    syncPreviewBounds('c', rect)
    await drain()
    expect(names()).toEqual(['open c', 'bounds c', 'close c', 'open c', 'bounds c'])
  })
})
