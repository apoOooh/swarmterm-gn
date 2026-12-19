import { valid } from './channel'
import { digest } from './protocol'

// Both clients compare a digest of the replacement without showing any of
// its bytes. Ten decimal digits preserve all 32 comparison bits.
export async function setupNumber(replacement: string): Promise<string> {
  if (!valid(replacement)) throw Error('Invalid pairing code')
  const hash = await digest(replacement)
  const number = Number.parseInt(hash.slice(0, 8), 16).toString().padStart(10, '0')
  return number.slice(0, 5) + ' ' + number.slice(5)
}
