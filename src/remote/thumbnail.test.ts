import { afterEach, expect, test, vi } from 'vitest'
import { MEDIA_THUMB_BYTES } from './protocol'
import { thumbnail } from './thumbnail'

function png(width: number, height: number) {
  const bytes = new Uint8Array(33)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(bytes.buffer).setUint32(16, width)
  new DataView(bytes.buffer).setUint32(20, height)
  return bytes.buffer
}
const decode = vi.fn(), encode = vi.fn(), close = vi.fn(), sizes: number[][] = []
vi.stubGlobal('createImageBitmap', decode)
vi.stubGlobal('OffscreenCanvas', class {
  constructor(width: number, height: number) { sizes.push([width, height]) }
  getContext() { return sizes.length < 4 ? { drawImage: vi.fn() } : null }
  convertToBlob = encode
})
afterEach(() => {
  vi.resetAllMocks()
  sizes.length = 0
})
const webp = (bytes: number) => new Blob([new Uint8Array(bytes)], { type: 'image/webp' })

test('unknown or huge images are never decoded', async () => {
  for (const data of [new ArrayBuffer(0), new ArrayBuffer(64), png(0, 10), png(60_000, 60_000), png(8000, 5001)])
    expect(await thumbnail(data)).toBeUndefined()
  expect(decode).not.toHaveBeenCalled()
})

test('a preview is bounded in pixels and bytes and frees the decoded image', async () => {
  decode.mockResolvedValue({ width: 420, height: 210, close })
  encode.mockResolvedValueOnce(webp(MEDIA_THUMB_BYTES + 1)).mockResolvedValueOnce(webp(3))
  expect(await thumbnail(png(4000, 2000))).toBe('AAAA')
  expect(decode).toHaveBeenCalledWith(expect.any(Blob), { resizeQuality: 'medium', resizeWidth: 420 })
  expect(sizes).toEqual([[420, 210]])
  expect(encode.mock.calls.map(([options]) => options.quality)).toEqual([0.8, 0.5])

  // A rotated photo decodes with its sides swapped. The preview still fits.
  decode.mockResolvedValue({ width: 420, height: 840, close })
  encode.mockResolvedValue(webp(MEDIA_THUMB_BYTES + 1))
  expect(await thumbnail(png(4000, 2000))).toBeUndefined()
  expect(sizes.at(-1)).toEqual([210, 420])

  // Small images are not enlarged. A failure still frees the image.
  decode.mockResolvedValue({ width: 8, height: 4, close })
  encode.mockRejectedValue(Error('encoder'))
  await expect(thumbnail(png(8, 4))).rejects.toThrow()
  expect(decode).toHaveBeenLastCalledWith(expect.any(Blob), undefined)
  expect(sizes.at(-1)).toEqual([8, 4])
  // Without a canvas a blank image must not pass for a preview.
  expect(await thumbnail(png(8, 4))).toBeUndefined()
  expect(encode).toHaveBeenCalledTimes(6)
  expect(close).toHaveBeenCalledTimes(4)
})
