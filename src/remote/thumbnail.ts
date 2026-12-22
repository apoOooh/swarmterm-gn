import { imageHeaderSize } from '@/lib/media-annotate'
import { MEDIA_THUMB_BYTES } from './protocol'

const SIDE = 420
// Four bytes per pixel while decoding. A small file can declare a huge image.
const MAX_PIXELS = 40_000_000

/**
 * A small WebP of an image as base64, or undefined if it cannot be made.
 * createImageBitmap decodes and convertToBlob encodes off the UI thread.
 */
export async function thumbnail(original: ArrayBuffer): Promise<string | undefined> {
  const size = imageHeaderSize(new Uint8Array(original))
  if (!size || !size.width || !size.height || size.width * size.height > MAX_PIXELS) return
  // One side is enough: the browser keeps the ratio, also for a rotated photo.
  const shrink = Math.max(size.width, size.height) > SIDE
  const bitmap = await createImageBitmap(new Blob([original]), shrink
    ? { resizeQuality: 'medium', ...(size.width < size.height ? { resizeHeight: SIDE } : { resizeWidth: SIDE }) }
    : undefined)
  try {
    const scale = Math.min(1, SIDE / Math.max(bitmap.width, bitmap.height))
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)))
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    for (const quality of [0.8, 0.5, 0.2]) {
      const blob = await canvas.convertToBlob({ type: 'image/webp', quality })
      if (blob.type !== 'image/webp') return
      if (blob.size > MEDIA_THUMB_BYTES) continue
      const bytes = new Uint8Array(await blob.arrayBuffer())
      let raw = ''
      for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192))
      return btoa(raw)
    }
  } finally {
    bitmap.close()
  }
}
